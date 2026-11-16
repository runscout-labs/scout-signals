import type { SourceDeps } from "./types.ts";

/** A source could not answer. The collector records it and tries again later. */
export class SourceError extends Error {
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  constructor(message: string, status?: number, retryAfterSeconds?: number) {
    super(message);
    this.name = "SourceError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Host and path only: query strings can hold API keys and must not reach logs. */
function safeUrl(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return "invalid url";
  }
}

export type RequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

export async function requestJson(deps: SourceDeps, url: string, options: RequestOptions = {}): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  let response: Awaited<ReturnType<SourceDeps["fetch"]>>;
  let text: string;
  try {
    response = await deps.fetch(url, {
      method: options.method ?? "GET",
      headers: { accept: "application/json", "user-agent": deps.userAgent, ...options.headers },
      body: options.body,
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    throw new SourceError(`${safeUrl(url)} did not answer: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new SourceError(
      `${safeUrl(url)} answered ${response.status}`,
      response.status,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SourceError(`${safeUrl(url)} did not return JSON`, response.status);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function query(params: Record<string, string | number | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
  return search.toString();
}

/** Narrowing helpers for API responses, which are untrusted JSON. */
export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
export function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : typeof value === "number" ? String(value) : undefined;
}
export function asDate(value: unknown): Date | undefined {
  if (typeof value === "number") return new Date(value * 1000);
  if (typeof value !== "string" || !value) return undefined;
  // Some APIs leave the timezone off; their times are UTC.
  const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
