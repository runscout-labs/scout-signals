import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import { backfillWatch, collectOnce, type CollectorDeps } from "../src/collector.ts";
import { createHttpServer } from "../src/http.ts";
import { signedHeaders } from "../src/signing.ts";
import type { Db, Store } from "../src/store.ts";
import { testStore } from "./support/db.ts";
import { ASKING, fakeSource, post, settings, type FakeSource } from "./support/fakes.ts";

const SECRET = "test-secret-0123456789abcdef0123456789";
let db: Db;
let store: Store;
let source: FakeSource;
let base: string;
let server: ReturnType<typeof createHttpServer>;
let databaseUp = true;

before(async () => {
  ({ db, store } = await testStore());
  source = fakeSource("hackernews");
  const other = fakeSource("bluesky", { engagements: true });
  const deps: CollectorDeps = { store, sources: [source, other], settings, sleep: async () => undefined, quiet: true };
  const realPing = store.ping;
  store.ping = async () => {
    if (!databaseUp) throw new Error("down");
    await realPing();
  };
  server = createHttpServer({
    sharedSecret: SECRET,
    store,
    sources: deps.sources,
    collect: () => collectOnce(deps, "http-test"),
    backfill: (watch, now) => backfillWatch(deps, watch, now),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
});

async function call(method: string, path: string, body?: unknown, options: { secret?: string; headers?: Record<string, string>; rawBody?: string } = {}) {
  const text = options.rawBody ?? (body === undefined ? "" : JSON.stringify(body));
  const headers = options.headers ?? signedHeaders(options.secret ?? SECRET, { method, path, body: text });
  const response = await fetch(`${base}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: method === "GET" ? undefined : text });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

test("health needs no signature and reports a database outage", async () => {
  const up = await fetch(`${base}/health`);
  assert.equal(up.status, 200);
  assert.deepEqual(await up.json(), { status: "ok" });
  databaseUp = false;
  const down = await fetch(`${base}/health`);
  assert.equal(down.status, 503);
  databaseUp = true;
});

test("everything else needs a valid, fresh signature for that exact request", async () => {
  assert.deepEqual(await call("GET", "/v1/sources", undefined, { headers: {} }), { status: 401, body: { error: "signature_missing" } });
  assert.equal((await call("GET", "/v1/sources", undefined, { secret: "another-secret-0123456789abcdef012345" })).body.error, "signature_invalid");

  const old = signedHeaders(SECRET, { method: "GET", path: "/v1/sources", body: "" }, new Date(Date.now() - 10 * 60_000));
  assert.equal((await call("GET", "/v1/sources", undefined, { headers: old })).body.error, "signature_stale");

  // A signature for one path or body does not open another.
  const forSources = signedHeaders(SECRET, { method: "GET", path: "/v1/sources", body: "" });
  assert.equal((await call("GET", "/v1/stats", undefined, { headers: forSources })).status, 401);
  const forBody = signedHeaders(SECRET, { method: "POST", path: "/v1/opt-outs", body: '{"handle":"a"}' });
  assert.equal((await call("POST", "/v1/opt-outs", undefined, { headers: forBody, rawBody: '{"handle":"b"}' })).status, 401);

  assert.equal((await call("GET", "/v1/sources")).status, 200);
  assert.equal((await call("GET", "/v1/nope")).status, 404);
});

test("sources lists what this deployment runs and what each network shows", async () => {
  const { body } = await call("GET", "/v1/sources");
  assert.deepEqual(body.sources.map((item: any) => item.name), ["hackernews", "bluesky"]);
  assert.deepEqual(body.sources[1].shows, { likers: true, reposters: true, replies: true });
});

test("watches: input is validated and cleaned", async () => {
  const put = (body: unknown) => call("PUT", "/v1/watches", body);
  assert.equal((await put({ campaignId: "c1", keywords: ["crm"] })).body.error, "workspaceId is required");
  assert.equal((await put({ workspaceId: "ws1", campaignId: "c 1; drop", keywords: ["crm"] })).body.error, "campaignId must be a short id");
  assert.equal((await put({ workspaceId: "ws1", campaignId: "c1" })).body.error, "keywords is required");
  assert.equal((await put({ workspaceId: "ws1", campaignId: "c1", keywords: [] })).body.error, "keywords needs at least one keyword");
  assert.match((await put({ workspaceId: "ws1", campaignId: "c1", keywords: ["a"] })).body.error, /2 to 80 characters/);
  assert.match((await put({ workspaceId: "ws1", campaignId: "c1", keywords: [5] })).body.error, /2 to 80 characters/);
  assert.match((await put({ workspaceId: "ws1", campaignId: "c1", keywords: Array.from({ length: 26 }, (_, i) => `keyword ${i}`) })).body.error, /at most 25/);
  assert.match((await put({ workspaceId: "ws1", campaignId: "c1", keywords: ["crm"], sources: ["reddit"] })).body.error, /unknown source "reddit"; this deployment runs: hackernews, bluesky/);
  assert.equal((await put({ workspaceId: "ws1", campaignId: "c1", keywords: ["crm"], enabled: "yes" })).body.error, "enabled must be true or false");
  assert.equal((await call("PUT", "/v1/watches", undefined, { rawBody: "not json" })).body.error, "Body must be JSON");
  assert.equal((await call("PUT", "/v1/watches", undefined, { rawBody: "[1]" })).body.error, "Body must be a JSON object");
  assert.equal((await call("PUT", "/v1/watches", undefined, { rawBody: JSON.stringify({ pad: "x".repeat(300_000) }) })).status, 413);

  const created = await put({ workspaceId: "ws1", campaignId: "c1", keywords: ["  CRM ", "crm", "Sales   Automation"], excludeKeywords: ["Real Estate"], sources: ["hackernews"] });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.watch.keywords, ["crm", "sales automation"], "trimmed, lower-cased, de-duplicated");
  assert.deepEqual(created.body.watch.excludeKeywords, ["real estate"]);
  assert.equal(created.body.watch.enabled, true);
  assert.equal(created.body.backfilledSignals, 0);

  // Same campaign again: updated in place, not duplicated.
  const updated = await put({ workspaceId: "ws1", campaignId: "c1", keywords: ["crm"] });
  assert.equal(updated.body.watch.id, created.body.watch.id);
  assert.deepEqual(updated.body.watch.sources, []);
  await put({ workspaceId: "ws2", campaignId: "c1", keywords: ["crm"] });

  const mine = await call("GET", "/v1/watches?workspaceId=ws1");
  assert.equal(mine.body.watches.length, 1);
  assert.equal((await call("GET", "/v1/watches")).body.error, "workspaceId is required");
});

test("collect runs a cycle; signals are listed per workspace with filters and paging", async () => {
  source.posts = Array.from({ length: 5 }, (_, index) => post({ minutesAgo: 10 + index, now: new Date(), text: ASKING, author: { handle: `person${index}`, name: `Person ${index}` } }));
  const ran = await call("POST", "/v1/collect");
  assert.equal(ran.status, 200);
  assert.equal(ran.body.stats.sources.hackernews.signals, 10, "5 posts for each of the two workspaces");

  const all = await call("GET", "/v1/signals?workspaceId=ws1");
  assert.equal(all.body.signals.length, 5);
  assert.equal(all.body.next, null);
  const signal = all.body.signals[0];
  assert.equal(signal.workspaceId, "ws1");
  assert.equal(signal.campaignId, "c1");
  assert.equal(signal.source, "hackernews");
  assert.equal(signal.keyword, "crm");
  assert.equal(signal.status, "new");
  assert.equal(signal.intent, "asking_recommendation");
  assert.equal(signal.text, ASKING);
  assert.ok(signal.person.handle.startsWith("person"));
  assert.ok(signal.url.startsWith("https://example.test/"));

  // Paging walks every signal exactly once.
  const seen: string[] = [];
  let path = "/v1/signals?workspaceId=ws1&limit=2";
  for (let page = 0; page < 5; page++) {
    const { body } = await call("GET", path);
    seen.push(...body.signals.map((item: any) => item.id));
    if (!body.next) break;
    path = `/v1/signals?workspaceId=ws1&limit=2&before=${encodeURIComponent(body.next)}`;
  }
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5);

  assert.equal((await call("GET", "/v1/signals?workspaceId=ws1&campaignId=other")).body.signals.length, 0);
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws1&source=bluesky")).body.signals.length, 0);
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws1&minScore=99")).body.signals.length, 0);
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws1&since=2099-01-01T00:00:00Z")).body.signals.length, 0);
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws1&since=2020-01-01T00:00:00Z")).body.signals.length, 5);
  assert.equal((await call("GET", "/v1/signals?workspaceId=nobody")).body.signals.length, 0);

  for (const bad of ["status=maybe", "limit=0", "limit=500", "minScore=abc", "since=yesterday", "before=x", "source=Hacker%20News"]) {
    assert.equal((await call("GET", `/v1/signals?workspaceId=ws1&${bad}`)).status, 400, bad);
  }
  assert.equal((await call("GET", "/v1/signals")).status, 400);
});

test("signal status can be changed only by the workspace that owns it", async () => {
  const id = (await call("GET", "/v1/signals?workspaceId=ws1&limit=1")).body.signals[0].id;
  assert.equal((await call("PATCH", `/v1/signals/${id}`, { workspaceId: "ws2", status: "dismissed" })).status, 404, "another workspace cannot touch it");
  assert.equal((await call("PATCH", `/v1/signals/${id}`, { workspaceId: "ws1", status: "nonsense" })).status, 400);
  assert.equal((await call("PATCH", `/v1/signals/${id}`, { workspaceId: "ws1", status: "lead_created" })).status, 200);
  assert.equal((await call("PATCH", `/v1/signals/${"0".repeat(32)}`, { workspaceId: "ws1", status: "dismissed" })).status, 404);
  const filtered = await call("GET", "/v1/signals?workspaceId=ws1&status=lead_created");
  assert.deepEqual(filtered.body.signals.map((item: any) => item.id), [id]);
});

test("a new watch on a known keyword gets signals straight away", async () => {
  const { body } = await call("PUT", "/v1/watches", { workspaceId: "ws3", campaignId: "late", keywords: ["crm"] });
  assert.equal(body.backfilledSignals, 5);
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws3")).body.signals.length, 5);
});

test("opt-out removes the person everywhere and is validated", async () => {
  assert.equal((await call("POST", "/v1/opt-outs", { source: "hackernews" })).body.error, "handle is required");
  assert.match((await call("POST", "/v1/opt-outs", { source: "Hacker News", handle: "x" })).body.error, /source must be/);
  const { status, body } = await call("POST", "/v1/opt-outs", { handle: "Person0" });
  assert.equal(status, 200);
  assert.deepEqual(body, { deletedPosts: 1, deletedEngagements: 0 });
  for (const workspace of ["ws1", "ws2", "ws3"]) {
    const { signals } = (await call("GET", `/v1/signals?workspaceId=${workspace}`)).body;
    assert.equal(signals.length, 4);
    assert.ok(signals.every((item: any) => item.person.handle !== "person0"));
  }
});

test("stats and watch deletion", async () => {
  const stats = await call("GET", "/v1/stats");
  assert.equal(stats.status, 200);
  assert.equal(stats.body.postsBySource.hackernews, 4);
  assert.ok(stats.body.lastRun.finishedAt);

  assert.equal((await call("DELETE", "/v1/watches?workspaceId=ws3&campaignId=late")).status, 200);
  assert.equal((await call("DELETE", "/v1/watches?workspaceId=ws3&campaignId=late")).status, 404);
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws3")).body.signals.length, 0, "its signals go with it");
  assert.equal((await call("GET", "/v1/signals?workspaceId=ws1")).body.signals.length, 4, "other workspaces keep theirs");
});

test("an unexpected failure answers 500 without leaking details", async () => {
  const realList = store.listWatches;
  store.listWatches = async () => {
    throw new Error("password=hunter2 connection refused");
  };
  const original = console.error;
  console.error = () => undefined;
  try {
    assert.deepEqual(await call("GET", "/v1/watches?workspaceId=ws1"), { status: 500, body: { error: "internal_error" } });
  } finally {
    console.error = original;
    store.listWatches = realList;
  }
});
