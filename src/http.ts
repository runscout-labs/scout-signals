import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { CycleStats } from "./collector.ts";
import { log } from "./log.ts";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verify } from "./signing.ts";
import type { Source } from "./sources/types.ts";
import { SIGNAL_STATUSES, type SignalStatus, type Store, type Watch } from "./store.ts";
import { normalizeKeyword } from "./text.ts";

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_KEYWORDS = 25;
export const MAX_KEYWORD_LENGTH = 80;

export type HttpDeps = {
  sharedSecret: string;
  store: Store;
  sources: Source[];
  /** Runs a collection cycle now; null when one is already running. */
  collect: () => Promise<CycleStats | null>;
  /** Fills a new watch from posts already stored. Returns how many signals it made. */
  backfill: (watch: Watch, now: Date) => Promise<number>;
  now?: () => Date;
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseObject(body: string) {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Body must be a JSON object");
  return value as Record<string, unknown>;
}

function idField(source: Record<string, unknown> | URLSearchParams, name: string, required = true) {
  const value = source instanceof URLSearchParams ? source.get(name) : source[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (typeof value !== "string" || value.length > 200 || !/^[\w.:@\-]+$/.test(value)) throw new HttpError(400, `${name} must be a short id`);
  return value;
}

function keywordList(value: unknown, name: string, required: boolean) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${name} is required`);
    return [];
  }
  if (!Array.isArray(value)) throw new HttpError(400, `${name} must be a list`);
  const keywords = [...new Set(value.map((item) => (typeof item === "string" ? normalizeKeyword(item) : "")))];
  if (keywords.some((keyword) => keyword.length < 2 || keyword.length > MAX_KEYWORD_LENGTH)) {
    throw new HttpError(400, `each of ${name} must be text of 2 to ${MAX_KEYWORD_LENGTH} characters`);
  }
  if (keywords.length > MAX_KEYWORDS) throw new HttpError(400, `${name} can hold at most ${MAX_KEYWORDS} keywords`);
  if (required && !keywords.length) throw new HttpError(400, `${name} needs at least one keyword`);
  return keywords;
}

export function createHttpServer(deps: HttpDeps) {
  const now = deps.now ?? (() => new Date());
  const sourceNames = deps.sources.map((source) => source.name);

  function sourceList(value: unknown) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new HttpError(400, "sources must be a list of source names");
    const unknown = (value as string[]).find((name) => !sourceNames.includes(name));
    if (unknown) throw new HttpError(400, `unknown source "${unknown}"; this deployment runs: ${sourceNames.join(", ")}`);
    return [...new Set(value as string[])];
  }

  async function route(method: string, path: string, params: URLSearchParams, body: string): Promise<[number, unknown]> {
    if (method === "GET" && path === "/v1/sources") {
      return [200, { sources: deps.sources.map((source) => ({ name: source.name, label: source.label, shows: source.shows, limits: source.limits })) }];
    }

    if (method === "PUT" && path === "/v1/watches") {
      const input = parseObject(body);
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
      const watch = await deps.store.upsertWatch(
        {
          workspaceId: idField(input, "workspaceId")!,
          campaignId: idField(input, "campaignId")!,
          keywords: keywordList(input.keywords, "keywords", true),
          excludeKeywords: keywordList(input.excludeKeywords, "excludeKeywords", false),
          sources: sourceList(input.sources),
          enabled: input.enabled !== false,
        },
        now(),
      );
      const backfilled = await deps.backfill(watch, now());
      return [200, { watch, backfilledSignals: backfilled }];
    }

    if (method === "GET" && path === "/v1/watches") {
      return [200, { watches: await deps.store.listWatches({ workspaceId: idField(params, "workspaceId") }) }];
    }

    if (method === "DELETE" && path === "/v1/watches") {
      const deleted = await deps.store.deleteWatch(idField(params, "workspaceId")!, idField(params, "campaignId")!);
      return deleted ? [200, { deleted: true }] : [404, { error: "watch_not_found" }];
    }

    if (method === "GET" && path === "/v1/signals") {
      const status = params.get("status") ?? undefined;
      if (status && !(SIGNAL_STATUSES as readonly string[]).includes(status)) throw new HttpError(400, `status must be one of ${SIGNAL_STATUSES.join(", ")}`);
      const source = params.get("source") ?? undefined;
      if (source && !/^[a-z]+$/.test(source)) throw new HttpError(400, "source must be a source name");
      const number = (name: string, fallback: number, min: number, max: number) => {
        const raw = params.get(name);
        if (raw === null || raw === "") return fallback;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < min || value > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
        return value;
      };
      const sinceText = params.get("since");
      const since = sinceText ? new Date(sinceText) : undefined;
      if (since && Number.isNaN(since.getTime())) throw new HttpError(400, "since must be a date");
      const before = params.get("before") ?? undefined;
      if (before && !/^\d{4}-\d\d-\d\dT[\d:.]+Z\|[0-9a-f]{32}$/.test(before)) throw new HttpError(400, "before must be the `next` value of an earlier page");
      const page = await deps.store.listSignals({
        workspaceId: idField(params, "workspaceId")!,
        campaignId: idField(params, "campaignId", false),
        status: status as SignalStatus | undefined,
        source,
        minScore: number("minScore", 0, 0, 100),
        since,
        before,
        hideDismissed: params.get("hideDismissed") === "true",
        limit: number("limit", 50, 1, 200),
      });
      return [200, page];
    }

    if (method === "GET" && path === "/v1/usage") {
      const days = Number(params.get("days") ?? "14");
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new HttpError(400, "days must be a whole number from 1 to 90");
      return [200, await deps.store.usage(idField(params, "workspaceId")!, new Date(now().getTime() - days * 86_400_000))];
    }

    const signalMatch = /^\/v1\/signals\/([0-9a-f]{32})$/.exec(path);
    if (method === "GET" && signalMatch) {
      const signal = await deps.store.getSignal(idField(params, "workspaceId")!, signalMatch[1]!);
      return signal ? [200, { signal }] : [404, { error: "signal_not_found" }];
    }
    if (method === "PATCH" && signalMatch) {
      const input = parseObject(body);
      if (typeof input.status !== "string" || !(SIGNAL_STATUSES as readonly string[]).includes(input.status)) {
        throw new HttpError(400, `status must be one of ${SIGNAL_STATUSES.join(", ")}`);
      }
      const updated = await deps.store.updateSignalStatus(signalMatch[1]!, idField(input, "workspaceId")!, input.status as SignalStatus, now());
      return updated ? [200, { updated: true }] : [404, { error: "signal_not_found" }];
    }

    if (method === "POST" && path === "/v1/opt-outs") {
      const input = parseObject(body);
      const source = input.source === undefined ? "*" : input.source;
      if (typeof source !== "string" || !/^(\*|[a-z]+)$/.test(source)) throw new HttpError(400, 'source must be a source name, or "*" for every network');
      if (typeof input.handle !== "string" || !input.handle.trim() || input.handle.length > 300) throw new HttpError(400, "handle is required");
      return [200, await deps.store.addOptOut(source, input.handle, now())];
    }

    if (method === "POST" && path === "/v1/collect") {
      const stats = await deps.collect();
      return stats ? [200, { ran: true, stats }] : [409, { ran: false, error: "already_running" }];
    }

    if (method === "GET" && path === "/v1/stats") return [200, await deps.store.stats(now())];

    throw new HttpError(404, "Not found");
  }

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        // Unsigned, for Render and the keep-alive ping: says nothing beyond up or down.
        const up = await deps.store.ping().then(
          () => true,
          () => false,
        );
        send(response, up ? 200 : 503, { status: up ? "ok" : "database_down" });
        return;
      }
      const body = await readBody(request);
      const verified = verify(
        deps.sharedSecret,
        {
          method: request.method ?? "GET",
          path: request.url ?? "/",
          body,
          timestamp: request.headers[TIMESTAMP_HEADER] as string | undefined,
          signature: request.headers[SIGNATURE_HEADER] as string | undefined,
        },
        now(),
      );
      if (!verified.ok) {
        send(response, 401, { error: `signature_${verified.reason}` });
        return;
      }
      const [status, result] = await route(request.method ?? "GET", url.pathname, url.searchParams, body);
      send(response, status, result);
    } catch (error) {
      if (error instanceof HttpError) {
        send(response, error.status, { error: error.message });
        return;
      }
      log("error", "request failed", { method: request.method, path: url.pathname, error });
      send(response, 500, { error: "internal_error" });
    }
  });
}
