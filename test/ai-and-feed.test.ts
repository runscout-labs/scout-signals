import assert from "node:assert/strict";
import test from "node:test";
import { runCycle, type CollectorDeps } from "../src/collector.ts";
import { JUDGE_BATCH_SIZE, createJudge, parseVerdicts, type Judge, type JudgeItem, type Verdict } from "../src/judge.ts";
import { SourceError } from "../src/sources/http.ts";
import { ownDomain } from "../src/text.ts";
import { testStore } from "./support/db.ts";
import { ASKING, NOW, fakeFetch, fakeSource, post, settings, type FakeSource } from "./support/fakes.ts";

// ---------- the model client ----------

test("parseVerdicts reads clean JSON, fenced JSON and JSON inside prose", () => {
  const ids = new Set(["a", "b", "c"]);
  const clean = parseVerdicts('{"items":[{"id":"a","intent":"asking_recommendation","reason":"wants a CRM","company":"Acme"},{"id":"b","intent":"none","reason":"promotion","company":null}]}', ids);
  assert.deepEqual(clean.get("a"), { intent: "asking_recommendation", reason: "wants a CRM", company: "Acme" });
  assert.deepEqual(clean.get("b"), { intent: "noise", reason: "promotion", company: undefined });

  const fenced = parseVerdicts('Sure!\n```json\n{"items":[{"id":"Item c","intent":"PROBLEM","reason":"data is messy","company":"none"}]}\n```', ids);
  assert.deepEqual(fenced.get("c"), { intent: "problem", reason: "data is messy", company: undefined });
});

test("parseVerdicts ignores what it cannot trust", () => {
  const ids = new Set(["a"]);
  assert.equal(parseVerdicts("I cannot help with that.", ids).size, 0);
  assert.equal(parseVerdicts('{"items": "nope"}', ids).size, 0);
  assert.equal(parseVerdicts('{"items":[{"id":"a","intent":"buy_now","reason":"x"}]}', ids).size, 0, "unknown label");
  assert.equal(parseVerdicts('{"items":[{"id":"zzz","intent":"none","reason":"x"}]}', ids).size, 0, "id that was not asked about");
  const twice = parseVerdicts('{"items":[{"id":"a","intent":"none","reason":"first"},{"id":"a","intent":"problem","reason":"second"}]}', ids);
  assert.equal(twice.get("a")!.reason, "first", "the first answer for an id wins");
  assert.equal(parseVerdicts('{"items":[{"id":"a","intent":"problem"}]}', ids).get("a")!.reason, "No reason given");
});

test("the judge sends one request per batch with the key, and turns thinking off on OpenRouter", async () => {
  const { deps, calls } = fakeFetch({
    "https://openrouter.ai/api/v1/chat/completions": { choices: [{ message: { content: '{"items":[{"id":"1","intent":"problem","reason":"needs help"}]}' } }] },
    "https://other.example/v1/chat/completions": { choices: [{ message: { content: "" } }] },
  });
  const judge = createJudge(deps, { apiKey: "sk-test", baseUrl: "https://openrouter.ai/api/v1/", model: "some/model" });
  const verdicts = await judge.judge([{ id: "1", keyword: "crm", text: "x".repeat(5000), context: "A thread about CRMs" }]);
  assert.equal(verdicts.get("1")!.intent, "problem");
  assert.equal(calls[0]!.headers.authorization, "Bearer sk-test");
  const body = JSON.parse(calls[0]!.body!);
  assert.equal(body.model, "some/model");
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.reasoning, { enabled: false });
  assert.match(body.messages[1].content, /Topic keyword: crm/);
  assert.match(body.messages[1].content, /In reply to: A thread about CRMs/);
  assert.ok(body.messages[1].content.length < 1300, "long posts are cut down before sending");

  const other = createJudge(deps, { apiKey: "k", baseUrl: "https://other.example/v1", model: "m" });
  await assert.rejects(other.judge([{ id: "1", keyword: "crm", text: "hello" }]), /returned no text/);
  assert.equal(JSON.parse(calls[1]!.body!).reasoning, undefined, "the OpenRouter-only option is not sent elsewhere");
  assert.equal((await judge.judge([])).size, 0);
  assert.equal(calls.length, 2, "nothing is sent for an empty batch");
});

// ---------- the AI pass inside a cycle ----------

function fakeJudge(decide: (item: JudgeItem) => Verdict | undefined): Judge & { batches: JudgeItem[][]; fail: Error | null } {
  const judge = {
    model: "fake",
    batches: [] as JudgeItem[][],
    fail: null as Error | null,
    async judge(items: JudgeItem[]) {
      judge.batches.push(items);
      if (judge.fail) throw judge.fail;
      return new Map(items.flatMap((item) => {
        const verdict = decide(item);
        return verdict ? [[item.id, verdict] as const] : [];
      }));
    },
  };
  return judge;
}

async function setup(sources: FakeSource[], judge: Judge | undefined, overrides: Partial<typeof settings> = {}) {
  const { db, store } = await testStore();
  let now = NOW;
  const deps: CollectorDeps = { store, sources, judge, settings: { ...settings, ...overrides }, now: () => now, sleep: async () => undefined, quiet: true };
  await store.upsertWatch({ workspaceId: "ws1", campaignId: "c1", keywords: ["crm"], excludeKeywords: [], sources: [], enabled: true }, NOW);
  return {
    db,
    store,
    run: () => runCycle(deps),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    signals: async () => (await store.listSignals({ workspaceId: "ws1", limit: 200 })).signals,
  };
}

const MARKETING = "Struggling with your CRM? Looking for a better way to track leads? Our platform has you covered.";

test("the AI pass removes what the rules let through, and only reads those", async () => {
  const source = fakeSource("hackernews");
  const judge = fakeJudge((item) =>
    item.text === MARKETING ? { intent: "noise", reason: "vendor marketing" } : { intent: "asking_recommendation", reason: "wants a CRM for an agency", company: "Brightside Agency" },
  );
  const { run, signals, db } = await setup([source], judge);
  source.posts = [post({ text: ASKING, author: { handle: "buyer" } }), post({ text: MARKETING, author: { handle: "vendor" } }), post({ text: "Our CRM rollout went live on Tuesday and the office had cake to celebrate." })];
  const stats = await run();

  assert.equal(judge.batches.length, 1);
  assert.equal(judge.batches[0]!.length, 2, "the plain mention never reaches the model");
  assert.equal(stats.sources.hackernews!.aiChecked, 2);
  assert.equal(stats.sources.hackernews!.aiRejected, 1);

  const found = await signals();
  assert.deepEqual(found.map((signal) => signal.person.handle), ["buyer"]);
  assert.equal(found[0]!.judgedBy, "ai");
  assert.equal(found[0]!.reason, "Asks for a recommendation: wants a CRM for an agency");
  assert.equal(found[0]!.person.company, "Brightside Agency");
  const rejected = await db.query<{ intent: string; reason: string; judged_by: string }>("select intent, reason, judged_by from signals.posts where author_handle = 'vendor'");
  assert.deepEqual(rejected.rows[0], { intent: "noise", reason: "AI check: vendor marketing", judged_by: "ai" });
});

test("the AI's kind replaces the rules' kind, with the standard score for it", async () => {
  const source = fakeSource("hackernews");
  const judge = fakeJudge(() => ({ intent: "competitor_complaint", reason: "leaving their current CRM" }));
  const { run, signals } = await setup([source], judge);
  source.posts = [post({ text: ASKING })];
  await run();
  const [signal] = await signals();
  assert.equal(signal!.intent, "competitor_complaint");
  assert.equal(signal!.score, 70);
});

test("posts are sent to the model in batches", async () => {
  const source = fakeSource("hackernews");
  const judge = fakeJudge(() => ({ intent: "asking_recommendation", reason: "ok" }));
  const { run } = await setup([source], judge);
  source.posts = Array.from({ length: JUDGE_BATCH_SIZE * 2 + 3 }, (_, index) => post({ minutesAgo: 5 + index }));
  await run();
  assert.deepEqual(judge.batches.map((batch) => batch.length), [JUDGE_BATCH_SIZE, JUDGE_BATCH_SIZE, 3]);
});

test("if the model fails, the rules' answer stands and collection carries on", async () => {
  const source = fakeSource("hackernews");
  const other = fakeSource("bluesky");
  const judge = fakeJudge(() => ({ intent: "noise", reason: "never used" }));
  judge.fail = new SourceError("openrouter.ai/api/v1/chat/completions answered 429", 429);
  const { run, signals } = await setup([source, other], judge);
  source.posts = [post({ text: ASKING }), post({ text: MARKETING })];
  other.posts = [post({ text: ASKING })];
  const stats = await run();
  // Networks run side by side, so each may try once before the failure is known; neither tries again.
  assert.ok(judge.batches.length >= 1 && judge.batches.length <= 2, "after a failure the model is left alone for the rest of the cycle");
  assert.equal((await signals()).length, 3, "the rules decided all three");
  assert.ok((await signals()).every((signal) => signal.judgedBy === "rules"));
  const errors = [...stats.sources.hackernews!.errors, ...stats.sources.bluesky!.errors];
  assert.equal(errors.length, judge.batches.length);
  assert.match(errors[0]!, /^ai check: .*429/);
  assert.equal(stats.sources.hackernews!.failed + stats.sources.bluesky!.failed, 0, "the searches themselves did not fail");
});

test("an item the model skips keeps the rules' answer", async () => {
  const source = fakeSource("hackernews");
  const judge = fakeJudge((item) => (item.text === ASKING ? undefined : { intent: "noise", reason: "marketing" }));
  const { run, signals } = await setup([source], judge);
  source.posts = [post({ text: ASKING }), post({ text: MARKETING })];
  const stats = await run();
  const found = await signals();
  assert.equal(found.length, 1);
  assert.equal(found[0]!.judgedBy, "rules");
  assert.equal(stats.sources.hackernews!.aiChecked, 1);
});

test("the daily cap on model calls is never exceeded", async () => {
  const source = fakeSource("hackernews");
  const judge = fakeJudge(() => ({ intent: "noise", reason: "rejected" }));
  const { run, signals, advance, store } = await setup([source], judge, { llmDailyRequests: 1 });
  source.posts = Array.from({ length: JUDGE_BATCH_SIZE + 2 }, (_, index) => post({ minutesAgo: 5 + index }));
  await run();
  assert.equal(judge.batches.length, 1);
  assert.equal((await signals()).length, 2, "the first batch was rejected by the model; the rest fell back to the rules");
  assert.equal((await store.stats(NOW)).requestsToday.llm, 1);

  const later = advance(24 * 3_600_000);
  source.posts.push(post({ minutesAgo: 1, now: later }));
  await run();
  assert.equal(judge.batches.length, 2, "the cap resets the next day");
});

test("replies are judged too, with the post as context", async () => {
  const source = fakeSource("bluesky", { engagements: true });
  const judge = fakeJudge((item) => (/sell/.test(item.text) ? { intent: "noise", reason: "pitching their own tool" } : { intent: "asking_recommendation", reason: "also looking" }));
  const { run, signals } = await setup([source], judge);
  const asking = post({ text: ASKING, author: { handle: "asker" } });
  source.posts = [asking];
  source.engagementsByPost.set(asking.externalId, [
    { kind: "reply", actor: { handle: "peer" }, externalId: "r1", text: "Same here, we are looking for a tool like this too. Any suggestions?", url: "https://example.test/r1" },
    { kind: "reply", actor: { handle: "seller" }, externalId: "r2", text: "Looking for a tool? We sell exactly that, any questions just ask us!", url: "https://example.test/r2" },
  ]);
  await run();
  assert.deepEqual((await signals()).map((signal) => signal.person.handle).sort(), ["asker", "peer"]);
  const replyBatch = judge.batches.at(-1)!;
  assert.equal(replyBatch.length, 2);
  assert.equal(replyBatch[0]!.context, ASKING);
  assert.equal(replyBatch[0]!.keyword, "crm");
});

test("video posts are never sent to the model, but their comments are", async () => {
  const source = fakeSource("youtube", { engagements: true, followEveryPost: true });
  const judge = fakeJudge(() => ({ intent: "asking_recommendation", reason: "choosing a CRM" }));
  const { run, signals } = await setup([source], judge);
  const video = post({ title: "Which CRM is best for agencies?", text: "We compare five tools." });
  source.posts = [video];
  source.engagementsByPost.set(video.externalId, [{ kind: "reply", actor: { handle: "UCbuyer" }, externalId: "c1", text: "Which one would you recommend for a five person agency?", url: "https://example.test/c1" }]);
  await run();
  assert.equal(judge.batches.length, 1);
  assert.equal(judge.batches[0]![0]!.id.includes("|reply|"), true);
  assert.deepEqual((await signals()).map((signal) => signal.person.handle), ["UCbuyer"]);
});

// ---------- dismissing, muting, single signal, usage ----------

test("dismissing a signal mutes that person for that campaign only, and restoring lifts it", async () => {
  const source = fakeSource("hackernews");
  const { run, signals, advance, store } = await setup([source], undefined);
  await store.upsertWatch({ workspaceId: "ws2", campaignId: "c2", keywords: ["crm"], excludeKeywords: [], sources: [], enabled: true }, NOW);
  source.posts = [post({ author: { handle: "Repeat" }, minutesAgo: 30 }), post({ author: { handle: "other" }, minutesAgo: 40 })];
  await run();
  const first = (await signals()).find((signal) => signal.person.handle === "Repeat")!;
  assert.equal(await store.updateSignalStatus(first.id, "ws1", "dismissed", NOW), true);

  const hidden = await store.listSignals({ workspaceId: "ws1", hideDismissed: true, limit: 50 });
  assert.deepEqual(hidden.signals.map((signal) => signal.person.handle), ["other"]);
  assert.equal((await signals()).length, 2, "still listed when dismissed ones are not hidden");

  let later = advance(4 * 3_600_000);
  source.posts.push(post({ author: { handle: "repeat" }, minutesAgo: 5, now: later }));
  await run();
  assert.equal((await signals()).length, 2, "no new signal from the muted person for this campaign");
  assert.equal((await store.listSignals({ workspaceId: "ws2", limit: 50 })).signals.length, 3, "the other workspace still gets it");

  assert.equal(await store.updateSignalStatus(first.id, "ws1", "new", NOW), true);
  later = advance(4 * 3_600_000);
  source.posts.push(post({ author: { handle: "repeat" }, minutesAgo: 5, now: later }));
  await run();
  assert.equal((await signals()).length, 3, "restored, so their next post counts again");
});

test("one signal can be fetched by id, only by its own workspace", async () => {
  const source = fakeSource("hackernews");
  const { run, signals, store } = await setup([source], undefined);
  source.posts = [post({ author: { handle: "jane", website: "https://www.acme.example/team" } as never })];
  await run();
  const [listed] = await signals();
  const single = await store.getSignal("ws1", listed!.id);
  assert.deepEqual(single, listed);
  assert.equal(single!.person.companyDomain, "acme.example");
  assert.equal(await store.getSignal("ws2", listed!.id), null);
  assert.equal(await store.getSignal("ws1", "0".repeat(32)), null);
});

test("usage sums a workspace's signals by day, network and status", async () => {
  const hn = fakeSource("hackernews");
  const bsky = fakeSource("bluesky");
  const { run, signals, store, advance } = await setup([hn, bsky], undefined);
  hn.posts = [post({ minutesAgo: 10 }), post({ minutesAgo: 20 })];
  bsky.posts = [post({ minutesAgo: 15 })];
  await run();
  await store.updateSignalStatus((await signals())[0]!.id, "ws1", "lead_created", NOW);
  const later = advance(24 * 3_600_000);
  hn.posts.push(post({ minutesAgo: 5, now: later }));
  await run();

  const usage = await store.usage("ws1", new Date(NOW.getTime() - 7 * 86_400_000));
  assert.deepEqual(usage.signalsByDay, { "2026-11-16": 3, "2026-11-17": 1 });
  assert.deepEqual(usage.signalsBySource, { bluesky: 1, hackernews: 3 });
  assert.deepEqual(usage.signalsByStatus, { lead_created: 1, new: 3 });
  assert.equal(usage.activeWatches, 1);
  assert.equal(usage.activeKeywords, 1);
  const none = await store.usage("nobody", new Date(0));
  assert.deepEqual(none.signalsByDay, {});
  assert.equal(none.activeWatches, 0);
});

test("ownDomain keeps company and personal domains and drops social and link pages", () => {
  assert.equal(ownDomain("https://www.Acme.com/about"), "acme.com");
  assert.equal(ownDomain("acme.io"), "acme.io");
  assert.equal(ownDomain("https://jane.acme.co.uk"), "jane.acme.co.uk");
  for (const url of ["https://github.com/jane", "https://jane.github.io", "https://linktr.ee/jane", "https://www.linkedin.com/in/jane", "https://x.com/jane", "https://jane.substack.com", "not a url", "http://localhost", "", null, undefined]) {
    assert.equal(ownDomain(url), undefined, String(url));
  }
});
