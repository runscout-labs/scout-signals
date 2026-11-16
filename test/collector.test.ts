import assert from "node:assert/strict";
import test from "node:test";
import { backfillWatch, collectOnce, runCycle, type CollectorDeps } from "../src/collector.ts";
import { SourceError } from "../src/sources/http.ts";
import type { Store } from "../src/store.ts";
import { testStore } from "./support/db.ts";
import { ASKING, CHATTER, NOW, PROMO, fakeSource, post, settings, type FakeSource } from "./support/fakes.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function setup(sources: FakeSource[], overrides: Partial<typeof settings> = {}) {
  const { db, store } = await testStore();
  let now = NOW;
  const deps: CollectorDeps = { store, sources, settings: { ...settings, ...overrides }, now: () => now, sleep: async () => undefined, quiet: true };
  return {
    db,
    store,
    deps,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
      return now;
    },
    now: () => now,
    run: () => runCycle(deps),
  };
}

async function watch(store: Store, campaignId: string, keywords: string[], extra: { workspaceId?: string; sources?: string[]; excludeKeywords?: string[]; enabled?: boolean } = {}) {
  return store.upsertWatch(
    { workspaceId: extra.workspaceId ?? "ws1", campaignId, keywords, excludeKeywords: extra.excludeKeywords ?? [], sources: extra.sources ?? [], enabled: extra.enabled ?? true },
    NOW,
  );
}

const signalsOf = async (store: Store, workspaceId = "ws1", campaignId?: string) => (await store.listSignals({ workspaceId, campaignId, limit: 200 })).signals;

test("first run looks back 7 days; later runs only take newer posts", async () => {
  const source = fakeSource("hackernews");
  const { store, run, advance, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.posts = [post({ minutesAgo: 60 }), post({ minutesAgo: 3 * 24 * 60 }), post({ minutesAgo: 8 * 24 * 60 })];

  const first = await run();
  assert.equal(source.searchCalls.length, 1);
  assert.equal(source.searchCalls[0]!.since.getTime(), NOW.getTime() - 7 * DAY, "7-day look-back on the first run");
  assert.equal(source.searchCalls[0]!.limit, 50);
  assert.equal(first.sources.hackernews!.postsNew, 2, "the 8-day-old post is outside the look-back");
  assert.equal(first.sources.hackernews!.signals, 2);

  // Not due yet: nothing is fetched.
  advance(HOUR);
  const second = await run();
  assert.equal(source.searchCalls.length, 1);
  assert.equal(second.sources.hackernews!.skippedNotDue, 1);

  // Due again: starts from the newest post already seen, and adds only what is new.
  const later = advance(3 * HOUR);
  const fresh = post({ minutesAgo: 10, now: later });
  source.posts.push(fresh);
  const third = await run();
  assert.equal(source.searchCalls.length, 2);
  assert.equal(source.searchCalls[1]!.since.getTime(), NOW.getTime() - HOUR, "continues from the newest post seen");
  assert.equal(third.sources.hackernews!.postsNew, 1);
  assert.equal(third.sources.hackernews!.signals, 1);
  assert.equal((await signalsOf(store)).length, 3);
  assert.equal((await db.query("select count(*) as n from signals.posts")).rows[0]!.n, 3);
});

test("a source that ignores `since` or repeats posts still never creates duplicates", async () => {
  const source = fakeSource("hackernews");
  const { store, run, advance } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  const same = post({ minutesAgo: 60 });
  source.posts = [same];
  source.search = async () => [same, same];
  await run();
  advance(4 * HOUR);
  const again = await run();
  assert.equal(again.sources.hackernews!.postsNew, 0);
  assert.equal((await signalsOf(store)).length, 1);
});

test("the per-keyword cap keeps the newest posts", async () => {
  const source = fakeSource("hackernews");
  const { store, run } = await setup([source], { maxPostsPerKeyword: 3 });
  await watch(store, "c1", ["crm"]);
  source.posts = Array.from({ length: 10 }, (_, index) => post({ minutesAgo: 10 + index, externalId: `n${index}` }));
  // A source that returns more than it was asked for is still cut down.
  source.search = async () => source.posts;
  const stats = await run();
  assert.equal(stats.sources.hackernews!.postsNew, 3);
  const kept = (await signalsOf(store)).map((signal) => signal.post.url).sort();
  assert.deepEqual(kept, ["n0", "n1", "n2"].map((id) => source.posts.find((item) => item.externalId === id)!.url).sort());
});

test("results are re-checked: loose matches, noise and plain chatter never become signals", async () => {
  const source = fakeSource("hackernews");
  const { store, run, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.posts = [
    post({ text: ASKING }),
    post({ text: "This was completely unrelated, can anyone recommend a good laptop for travel?" }),
    post({ text: PROMO }),
    post({ text: CHATTER }),
    post({ kind: "comment", title: "Ask HN: which CRM do you recommend?", text: "Interesting thread, following along with it for now." }),
    post({ title: "Which CRM for a tiny team?", text: "Looking for a tool that is simple." }),
  ];
  const stats = await run();
  const signals = await signalsOf(store);
  assert.equal(signals.length, 2, "only the real asks");
  assert.ok(signals.every((signal) => signal.intent === "asking_recommendation" && signal.score >= 40));
  assert.match(signals[0]!.reason, /Asks for a recommendation/);
  assert.equal(stats.sources.hackernews!.postsFound, 5, "the laptop post does not contain the keyword");
  const stored = await db.query<{ intent: string }>("select intent from signals.posts order by intent");
  assert.deepEqual(stored.rows.map((row) => row.intent), ["asking_recommendation", "asking_recommendation", "engaging", "engaging", "noise"]);
});

test("a post watched by two workspaces is fetched and stored once, with a signal for each", async () => {
  const source = fakeSource("hackernews");
  const { store, run, db } = await setup([source]);
  await watch(store, "c1", ["crm"], { workspaceId: "ws1" });
  await watch(store, "c9", ["crm", "helpdesk"], { workspaceId: "ws2" });
  source.posts = [post({ text: `${ASKING} Also need a helpdesk.` })];
  await run();
  assert.equal(source.searchCalls.filter((call) => call.keyword === "crm").length, 1, "one fetch for both workspaces");
  assert.equal(source.searchCalls.length, 2, "crm and helpdesk");
  assert.equal((await db.query("select count(*) as n from signals.posts")).rows[0]!.n, 1);
  assert.equal((await db.query("select count(*) as n from signals.post_keywords")).rows[0]!.n, 2);
  assert.equal((await signalsOf(store, "ws1")).length, 1);
  assert.equal((await signalsOf(store, "ws2")).length, 1, "matching two keywords is still one signal");
  assert.equal((await signalsOf(store, "ws1"))[0]!.workspaceId, "ws1");
});

test("a failing source retries later with growing gaps and never blocks the others", async () => {
  const broken = fakeSource("bluesky");
  const healthy = fakeSource("hackernews");
  const { store, run, advance, now } = await setup([broken, healthy]);
  await watch(store, "c1", ["crm", "helpdesk"]);
  broken.failSearch = new SourceError("api.bsky.app answered 503", 503);
  healthy.posts = [post({})];

  const first = await run();
  assert.equal(first.sources.bluesky!.failed, 2);
  assert.match(first.sources.bluesky!.errors[0]!, /crm: api\.bsky\.app answered 503/);
  assert.equal(first.sources.hackernews!.signals, 1, "the healthy source is unaffected");

  let cursors = await store.cursors();
  assert.equal(cursors.get("bluesky\ncrm")!.failCount, 1);
  assert.equal(cursors.get("bluesky\ncrm")!.nextRunAt!.getTime(), now().getTime() + 15 * 60_000);
  assert.equal(cursors.get("bluesky\ncrm")!.lastSeenAt, null);

  advance(5 * 60_000);
  await run();
  assert.equal(broken.searchCalls.length, 2, "not retried before the wait is over");

  advance(15 * 60_000);
  await run();
  cursors = await store.cursors();
  assert.equal(cursors.get("bluesky\ncrm")!.failCount, 2);
  assert.equal(cursors.get("bluesky\ncrm")!.nextRunAt!.getTime(), now().getTime() + 30 * 60_000, "the gap doubles");

  // It recovers: the look-back still starts where it would have, so nothing was lost.
  broken.failSearch = null;
  broken.posts = [post({ minutesAgo: 30, now: now() })];
  advance(31 * 60_000);
  const recovered = await run();
  assert.equal(recovered.sources.bluesky!.signals, 1);
  assert.equal(broken.searchCalls.at(-1)!.since.getTime(), now().getTime() - 7 * DAY);
  assert.equal((await store.cursors()).get("bluesky\ncrm")!.failCount, 0);
  assert.deepEqual((await store.stats(now())).failingSearches, []);
});

test("a rate limit's Retry-After is respected", async () => {
  const source = fakeSource("hackernews");
  const { store, run, now } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.failSearch = new SourceError("hn.algolia.com answered 429", 429, 2 * 3600);
  await run();
  assert.equal((await store.cursors()).get("hackernews\ncrm")!.nextRunAt!.getTime(), now().getTime() + 2 * HOUR);
});

test("a crash inside one source is contained", async () => {
  const crashing = fakeSource("lemmy");
  const healthy = fakeSource("hackernews");
  const { store, run } = await setup([crashing, healthy]);
  await watch(store, "c1", ["crm"]);
  crashing.search = async () => [{ ...post({}), author: undefined as never }];
  healthy.posts = [post({})];
  const stats = await run();
  assert.equal(stats.sources.hackernews!.signals, 1);
  assert.equal(stats.sources.lemmy!.errors.length, 1);
});

test("opted-out people are never stored, as authors or as engagers", async () => {
  const source = fakeSource("bluesky", { engagements: true });
  const { store, run, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  await store.addOptOut("bluesky", "Private.Person", NOW);
  await store.addOptOut("*", "everywhere@example", NOW);
  const kept = post({ author: { handle: "open.person" } });
  source.posts = [post({ author: { handle: "private.person" } }), post({ author: { handle: "Everywhere@Example" } }), kept];
  source.engagementsByPost.set(kept.externalId, [
    { kind: "like", actor: { handle: "PRIVATE.person" } },
    { kind: "like", actor: { handle: "fan.person" } },
  ]);
  await run();
  const handles = await db.query<{ h: string }>("select author_handle as h from signals.posts union all select actor_handle from signals.engagements order by 1");
  assert.deepEqual(handles.rows.map((row) => row.h), ["fan.person", "open.person"]);
});

test("opting out later deletes what was already stored about that person", async () => {
  const source = fakeSource("bluesky", { engagements: true });
  const { store, run, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  const theirs = post({ author: { handle: "leaver" } });
  const other = post({ author: { handle: "stayer" } });
  source.posts = [theirs, other];
  source.engagementsByPost.set(other.externalId, [{ kind: "like", actor: { handle: "Leaver" } }, { kind: "like", actor: { handle: "fan" } }]);
  await run();
  assert.equal((await signalsOf(store)).length, 4);

  assert.deepEqual(await store.addOptOut("bluesky", " LEAVER ", NOW), { deletedPosts: 1, deletedEngagements: 1 });
  const left = await signalsOf(store);
  assert.deepEqual(left.map((signal) => signal.person.handle).sort(), ["fan", "stayer"]);
  assert.equal((await db.query("select count(*) as n from signals.posts where lower(author_handle) = 'leaver'")).rows[0]!.n, 0);
});

test("exclude keywords and per-watch source choices are applied per campaign", async () => {
  const hn = fakeSource("hackernews");
  const bsky = fakeSource("bluesky");
  const { store, run } = await setup([hn, bsky]);
  await watch(store, "all", ["crm"]);
  await watch(store, "picky", ["crm"], { excludeKeywords: ["real estate"], sources: ["hackernews"] });
  await watch(store, "off", ["crm"], { enabled: false });
  hn.posts = [post({ text: ASKING }), post({ text: `${ASKING} It is for a real-estate office.` })];
  bsky.posts = [post({ text: ASKING })];
  await run();
  assert.equal((await signalsOf(store, "ws1", "all")).length, 3);
  const picky = await signalsOf(store, "ws1", "picky");
  assert.equal(picky.length, 1, "no Bluesky, and no real-estate post");
  assert.equal(picky[0]!.source, "hackernews");
  assert.equal((await signalsOf(store, "ws1", "off")).length, 0);
});

test("with no enabled watches nothing is fetched", async () => {
  const source = fakeSource("hackernews");
  const { store, run } = await setup([source]);
  await watch(store, "off", ["crm"], { enabled: false });
  const stats = await run();
  assert.equal(source.searchCalls.length, 0);
  assert.equal(stats.watches, 0);
});

test("likers, reposters and repliers of an intent post become signals; the rest are not stored", async () => {
  const source = fakeSource("bluesky", { engagements: true });
  const { store, run, advance, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  const asking = post({ text: ASKING, author: { handle: "asker" } });
  const chatter = post({ text: CHATTER });
  source.posts = [asking, chatter];
  source.engagementsByPost.set(asking.externalId, [
    { kind: "like", actor: { handle: "liker", name: "Liker", bio: "Ops at Acme", website: "https://acme.example" } },
    { kind: "repost", actor: { handle: "booster" } },
    { kind: "like", actor: { handle: "ASKER" } },
    { kind: "reply", actor: { handle: "seller" }, externalId: "r1", text: "Check out our CRM, sign up free today at example dot com!", url: "https://example.test/r1" },
    { kind: "reply", actor: { handle: "peer" }, externalId: "r2", text: "Same here, we are looking for a tool like this too. Any suggestions?", url: "https://example.test/r2" },
    { kind: "reply", actor: { handle: "nod" }, externalId: "r3", text: "Good question, I will follow this thread closely.", url: "https://example.test/r3" },
  ]);

  const stats = await run();
  assert.deepEqual(source.engagementCalls, [asking.externalId], "only the intent post is followed");
  assert.equal(stats.sources.bluesky!.postsFollowed, 1);
  assert.equal(stats.sources.bluesky!.engagementsNew, 3);

  const signals = await signalsOf(store);
  const byPerson = Object.fromEntries(signals.map((signal) => [signal.person.handle, signal]));
  assert.deepEqual(Object.keys(byPerson).sort(), ["asker", "booster", "liker", "peer"]);
  assert.equal(byPerson.liker!.kind, "like");
  assert.equal(byPerson.liker!.intent, "engaged");
  assert.equal(byPerson.liker!.score, Math.round(byPerson.asker!.score / 2));
  assert.match(byPerson.liker!.reason, /^Liked a post that asks for a recommendation/);
  assert.deepEqual(byPerson.liker!.person, { handle: "liker", name: "Liker", url: null, bio: "Ops at Acme", website: "https://acme.example", company: null, companyDomain: "acme.example" });
  assert.equal(byPerson.liker!.post.author.handle, "asker");
  assert.equal(byPerson.liker!.url, asking.url);
  assert.equal(byPerson.booster!.kind, "repost");
  assert.equal(byPerson.peer!.kind, "reply");
  assert.equal(byPerson.peer!.intent, "asking_recommendation");
  assert.equal(byPerson.peer!.text, "Same here, we are looking for a tool like this too. Any suggestions?");
  assert.equal(byPerson.peer!.url, "https://example.test/r2");
  const stored = await db.query<{ h: string }>("select actor_handle as h from signals.engagements order by 1");
  assert.deepEqual(stored.rows.map((row) => row.h), ["booster", "liker", "peer"], "the promoter, the nodder and the author's own like are not stored");

  // Next cycles: no duplicates, new likers are added, and following stops after followDays.
  advance(4 * HOUR);
  source.engagementsByPost.get(asking.externalId)!.push({ kind: "like", actor: { handle: "latecomer" } });
  const second = await run();
  assert.equal(second.sources.bluesky!.engagementsNew, 1);
  assert.equal((await signalsOf(store)).length, 5);

  advance(3 * DAY);
  await run();
  assert.equal(source.engagementCalls.length, 2, "not followed after 3 days");
});

test("a failing engagement read does not lose the post or stop the cycle", async () => {
  const source = fakeSource("bluesky", { engagements: true });
  const { store, run, advance } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  const first = post({ minutesAgo: 10 });
  const second = post({ minutesAgo: 20 });
  source.posts = [first, second];
  let fail = true;
  source.engagements = async (found) => {
    if (fail && found.externalId === first.externalId) throw new SourceError("public.api.bsky.app answered 500", 500);
    return [{ kind: "like", actor: { handle: `fan-of-${found.externalId}` } }];
  };
  const stats = await run();
  assert.equal(stats.sources.bluesky!.postsFollowed, 1);
  assert.match(stats.sources.bluesky!.errors[0]!, /follow .* answered 500/);
  assert.equal((await signalsOf(store)).length, 3);

  fail = false;
  advance(10 * 60_000);
  const retry = await run();
  assert.equal(retry.sources.bluesky!.postsFollowed, 1, "only the post that failed is read again this soon");
  assert.equal((await signalsOf(store)).length, 4);
});

test("on a video network the commenters are the signal, not the uploader", async () => {
  const source = fakeSource("youtube", { engagements: true, followEveryPost: true, limits: { hardRetentionDays: 30 } });
  const { store, run, advance, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  const video = post({ title: "Which CRM is best for agencies? Full review", text: "We compare five tools.", author: { handle: "UCreviewer" } });
  source.posts = [video];
  source.engagementsByPost.set(video.externalId, [
    { kind: "reply", actor: { handle: "UCbuyer", name: "@buyer" }, externalId: "c1", text: "Which one would you recommend for a five person agency?", url: "https://example.test/c1" },
    { kind: "reply", actor: { handle: "UCfan" }, externalId: "c2", text: "Great video as always, thanks for making these!", url: "https://example.test/c2" },
    { kind: "like", actor: { handle: "UCliker" } },
  ]);
  await run();
  const signals = await signalsOf(store);
  assert.deepEqual(signals.map((signal) => signal.person.handle), ["UCbuyer"]);
  assert.equal(signals[0]!.post.title, video.title);

  // YouTube's rule: stored data is gone after 30 days, even with a kept signal.
  await store.updateSignalStatus(signals[0]!.id, "ws1", "lead_created", NOW);
  advance(31 * DAY);
  const later = await run();
  assert.equal(later.deletedPosts, 1);
  assert.equal((await db.query("select count(*) as n from signals.engagements")).rows[0]!.n, 0);
});

test("daily budgets stop searches before a quota is exceeded, and reset the next day", async () => {
  const source = fakeSource("youtube", { limits: { searchCost: 2, searchesPerDay: 5 } });
  const { store, run, advance, now } = await setup([source]);
  await watch(store, "c1", ["one", "two", "three", "four"]);
  const first = await run();
  assert.equal(first.sources.youtube!.searches, 2, "2 searches of cost 2 fit in a budget of 5");
  assert.equal(first.sources.youtube!.skippedBudget, 2);
  assert.equal(first.sources.youtube!.failed, 0, "running out of budget is not a failure");
  assert.deepEqual((await store.stats(now())).requestsToday, { "youtube:search": 4 });

  advance(DAY);
  const next = await run();
  assert.equal(next.sources.youtube!.searches, 2);
  assert.deepEqual(source.searchCalls.slice(2).map((call) => call.keyword), ["three", "four"], "the keywords that waited go first on the new day");
  assert.equal(next.sources.youtube!.skippedBudget, 2);
});

test("a source's own minimum interval overrides the global one", async () => {
  const source = fakeSource("stackexchange", { limits: { minSearchIntervalMinutes: 360 } });
  const { store, run, advance } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  await run();
  advance(4 * HOUR);
  await run();
  assert.equal(source.searchCalls.length, 1, "3h global interval, 6h for this source");
  advance(3 * HOUR);
  await run();
  assert.equal(source.searchCalls.length, 2);
});

test("profiles are read only for people who qualify, within the cap", async () => {
  const source = fakeSource("hackernews", { profile: true, limits: { readsPerDay: 2 } });
  const { store, run } = await setup([source], { maxProfilesPerSearch: 5 });
  await watch(store, "c1", ["crm"]);
  source.posts = [post({ text: CHATTER, author: { handle: "chatty" } }), ...["a", "b", "c"].map((handle, index) => post({ author: { handle }, minutesAgo: 10 + index }))];
  await run();
  assert.deepEqual(source.profileCalls, ["a", "b"], "the chatter author is skipped; the daily read budget stops the third");
  const people = Object.fromEntries((await signalsOf(store)).map((signal) => [signal.person.handle, signal.person]));
  assert.equal(people.a!.bio, "Founder at a Ltd");
  assert.equal(people.a!.website, "https://a.example");
  assert.equal(people.c!.bio, null);
});

test("a profile lookup that fails does not lose the post", async () => {
  const source = fakeSource("hackernews", { profile: true });
  const { store, run } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.profile = async () => {
    throw new SourceError("firebase answered 500", 500);
  };
  source.posts = [post({})];
  const stats = await run();
  assert.equal(stats.sources.hackernews!.failed, 0);
  assert.equal((await signalsOf(store)).length, 1);
});

test("old raw posts are deleted; posts whose signal became a lead are kept", async () => {
  const source = fakeSource("hackernews");
  const { store, run, advance, db } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.posts = [post({ minutesAgo: 60, author: { handle: "lead" } }), post({ minutesAgo: 120, author: { handle: "ignored" } }), post({ text: CHATTER, minutesAgo: 30 })];
  await run();
  const lead = (await signalsOf(store)).find((signal) => signal.person.handle === "lead")!;
  assert.equal(await store.updateSignalStatus(lead.id, "ws1", "lead_created", NOW), true);

  advance(29 * DAY);
  assert.equal((await run()).deletedPosts, 0);
  advance(2 * DAY);
  assert.equal((await run()).deletedPosts, 2);
  const left = await db.query<{ h: string }>("select author_handle as h from signals.posts");
  assert.deepEqual(left.rows.map((row) => row.h), ["lead"]);
  assert.equal((await signalsOf(store)).length, 1);
});

test("a new watch is filled at once from posts already stored for its keywords", async () => {
  const source = fakeSource("hackernews");
  const { store, run, deps } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.posts = [post({ text: ASKING }), post({ text: `${ASKING} For a real estate team.` }), post({ text: CHATTER })];
  await run();

  const late = await watch(store, "late", ["crm"], { workspaceId: "ws2", excludeKeywords: ["real estate"] });
  assert.equal(await backfillWatch(deps, late, NOW), 1);
  assert.equal(await backfillWatch(deps, late, NOW), 0, "running it again adds nothing");
  assert.equal((await signalsOf(store, "ws2")).length, 1);
  assert.equal(source.searchCalls.length, 1, "no extra fetch");

  const disabled = await watch(store, "off", ["crm"], { workspaceId: "ws3", enabled: false });
  assert.equal(await backfillWatch(deps, disabled, NOW), 0);
});

test("only one cycle runs at a time; an abandoned lease expires", async () => {
  const source = fakeSource("hackernews");
  const { store, deps, advance } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  source.search = async () => {
    await gate;
    return [];
  };
  const running = collectOnce(deps, "instance-a");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await collectOnce(deps, "instance-b"), null, "a second instance is turned away");
  assert.equal(await collectOnce(deps, "instance-a"), null, "and so is a second run in the same instance");
  release();
  assert.ok(await running);
  assert.ok(await collectOnce(deps, "instance-b"), "free again once the first has finished");

  assert.equal(await store.acquireLease("collector", "crashed", deps.now!(), 1800), true);
  assert.equal(await collectOnce(deps, "instance-b"), null);
  advance(31 * 60_000);
  assert.ok(await collectOnce(deps, "instance-b"), "a crashed holder's lease runs out");
});

test("every cycle is recorded for the stats endpoint", async () => {
  const source = fakeSource("hackernews");
  const { store, run, now } = await setup([source]);
  await watch(store, "c1", ["crm"]);
  source.posts = [post({})];
  await run();
  const stats = await store.stats(now());
  assert.deepEqual(stats.postsBySource, { hackernews: 1 });
  assert.deepEqual(stats.signalsBySource, { hackernews: 1 });
  assert.equal(stats.lastRun!.stats.sources.hackernews.signals, 1);
});
