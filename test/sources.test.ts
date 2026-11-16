import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { createBluesky } from "../src/sources/bluesky.ts";
import { createHackerNews } from "../src/sources/hackernews.ts";
import { SourceError, requestJson } from "../src/sources/http.ts";
import { buildSources } from "../src/sources/index.ts";
import { createLemmy } from "../src/sources/lemmy.ts";
import { createMastodon, keywordToHashtag } from "../src/sources/mastodon.ts";
import { createStackExchange } from "../src/sources/stackexchange.ts";
import { createYouTube } from "../src/sources/youtube.ts";
import { fakeFetch } from "./support/fakes.ts";

const since = new Date("2026-11-10T00:00:00.000Z");
const options = { since, limit: 50 };

// ---------- shared HTTP helper ----------

test("requestJson sends the user agent and reports failures without the query string", async () => {
  const { deps, calls } = fakeFetch({
    "https://ok.test/": { fine: true },
    "https://limited.test/": () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
    "https://html.test/": () => new Response("<html>", { status: 200 }),
  });
  assert.deepEqual(await requestJson(deps, "https://ok.test/a"), { fine: true });
  assert.equal(calls[0]!.headers["user-agent"], "scout-signals-test");

  await assert.rejects(requestJson(deps, "https://limited.test/x?key=SECRET-KEY"), (error: unknown) => {
    assert.ok(error instanceof SourceError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 120);
    assert.ok(!error.message.includes("SECRET-KEY"), "API keys must never reach logs");
    return true;
  });
  await assert.rejects(requestJson(deps, "https://html.test/x"), /did not return JSON/);
  await assert.rejects(requestJson(deps, "https://missing.test/x"), /answered 404/);
  await assert.rejects(
    requestJson({ ...deps, fetch: async () => Promise.reject(new Error("socket hang up")) }, "https://down.test/x?key=SECRET-KEY"),
    (error: unknown) => error instanceof SourceError && error.status === undefined && !error.message.includes("SECRET-KEY"),
  );
});

// ---------- Hacker News ----------

test("Hacker News: searches the exact phrase newer than the cursor and maps stories and comments", async () => {
  const { deps, calls } = fakeFetch({
    "https://hn.algolia.com/api/v1/search_by_date": {
      hits: [
        { objectID: "101", author: "alice", created_at_i: 1794300000, title: "Ask HN: Best CRM for a small agency?", story_text: "We&#x27;ve <i>outgrown</i> sheets.<p>Ideas?", _tags: ["story", "author_alice"] },
        { objectID: "102", author: "bob", created_at_i: 1794300600, comment_text: "<p>We moved off HubSpot last year.</p>", story_title: "CRM thread", story_id: 101, parent_id: 101, _tags: ["comment"] },
        { objectID: "103", created_at_i: 1794300700, comment_text: "no author" },
      ],
    },
    "https://hacker-news.firebaseio.com/v0/user/alice.json": { id: "alice", about: "Founder of Acme. <a href=\"https://acme.example\">https://acme.example</a>" },
    "https://hacker-news.firebaseio.com/v0/user/bob.json": { id: "bob" },
  });
  const source = createHackerNews(deps);
  const posts = await source.search("small agency", options);

  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("query"), '"small agency"');
  assert.equal(url.searchParams.get("tags"), "(story,comment)");
  assert.equal(url.searchParams.get("numericFilters"), `created_at_i>${since.getTime() / 1000}`);
  assert.equal(url.searchParams.get("hitsPerPage"), "50");

  assert.equal(posts.length, 2, "a hit without an author is dropped");
  assert.deepEqual(posts[0], {
    externalId: "101",
    kind: "post",
    url: "https://news.ycombinator.com/item?id=101",
    title: "Ask HN: Best CRM for a small agency?",
    text: "We've outgrown sheets.\nIdeas?",
    author: { handle: "alice", url: "https://news.ycombinator.com/user?id=alice" },
    postedAt: new Date(1794300000 * 1000),
    parentExternalId: undefined,
  });
  assert.equal(posts[1]!.kind, "comment");
  assert.equal(posts[1]!.text, "We moved off HubSpot last year.");
  assert.equal(posts[1]!.parentExternalId, "101");

  assert.deepEqual(await source.profile!(posts[0]!.author), { bio: "Founder of Acme. https://acme.example", website: "https://acme.example" });
  assert.deepEqual(await source.profile!(posts[1]!.author), {});
  assert.deepEqual(source.shows, { likers: false, reposters: false, replies: false });
});

// ---------- Bluesky ----------

const blueskyPost = {
  uri: "at://did:plc:abc/app.bsky.feed.post/3kxyz",
  author: { did: "did:plc:abc", handle: "jane.acme.example", displayName: "Jane Doe" },
  record: { text: "Any alternatives to RivalCo for a small team?", createdAt: "2026-11-15T10:00:00.000Z" },
};
const blueskyReplyPost = {
  uri: "at://did:plc:def/app.bsky.feed.post/3kreply",
  author: { did: "did:plc:def", handle: "sam.bsky.social" },
  record: { text: "Same question here", createdAt: "2026-11-15T11:00:00.000Z", reply: { parent: { uri: blueskyPost.uri } } },
};

test("Bluesky without a login: searches the open host, falls back when one host refuses", async () => {
  const { deps, calls } = fakeFetch({
    "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts": () => new Response("forbidden", { status: 403 }),
    "https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts": { posts: [blueskyPost, blueskyReplyPost, { uri: "at://x/y/z", author: { handle: "handle.invalid" }, record: { text: "x", createdAt: "2026-11-15T10:00:00Z" } }] },
  });
  const posts = await createBluesky(deps).search("rivalco", options);
  assert.equal(calls.length, 2);
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("q"), '"rivalco"');
  assert.equal(url.searchParams.get("sort"), "latest");
  assert.equal(url.searchParams.get("since"), since.toISOString());
  assert.equal(calls[0]!.headers.authorization, undefined);

  assert.equal(posts.length, 2, "an account with an invalid handle is dropped");
  assert.deepEqual(posts[0], {
    externalId: blueskyPost.uri,
    kind: "post",
    url: "https://bsky.app/profile/jane.acme.example/post/3kxyz",
    text: "Any alternatives to RivalCo for a small team?",
    author: { handle: "jane.acme.example", name: "Jane Doe", url: "https://bsky.app/profile/jane.acme.example", bio: undefined, website: "https://jane.acme.example" },
    postedAt: new Date("2026-11-15T10:00:00.000Z"),
    parentExternalId: undefined,
  });
  assert.equal(posts[1]!.kind, "comment");
  assert.equal(posts[1]!.author.website, undefined, "a bsky.social handle is not a personal site");
});

test("Bluesky without a login: a real error is not hidden by the fallback", async () => {
  const { deps, calls } = fakeFetch({ "https://api.bsky.app/": () => new Response("bad", { status: 400 }) });
  await assert.rejects(createBluesky(deps).search("x y", options), /answered 400/);
  assert.equal(calls.length, 1);
});

test("Bluesky with a login: searches through the account's server and renews an expired session once", async () => {
  let logins = 0;
  let searches = 0;
  const { deps, calls } = fakeFetch({
    "https://pds.example/xrpc/com.atproto.server.createSession": (_url, call) => {
      logins++;
      assert.deepEqual(JSON.parse(call.body!), { identifier: "scout.example", password: "app-pass" });
      return { accessJwt: `token-${logins}` };
    },
    "https://pds.example/xrpc/app.bsky.feed.searchPosts": (_url, call) => {
      searches++;
      if (call.headers.authorization === "Bearer token-1" && searches === 2) return new Response("expired", { status: 400 });
      return { posts: [blueskyPost] };
    },
  });
  const source = createBluesky(deps, { handle: "scout.example", appPassword: "app-pass", service: "https://pds.example/" });
  assert.equal((await source.search("rivalco", options)).length, 1);
  assert.equal((await source.search("rivalco", options)).length, 1, "second search hits an expired session and recovers");
  assert.equal(logins, 2);
  assert.equal(calls.filter((call) => call.url.includes("searchPosts")).at(-1)!.headers.authorization, "Bearer token-2");
  assert.ok(calls.every((call) => !call.url.includes("api.bsky.app")), "nothing goes to the open hosts");
});

test("Bluesky with a login: a wrong password fails instead of looping", async () => {
  const { deps, calls } = fakeFetch({ "https://bsky.social/xrpc/com.atproto.server.createSession": () => new Response("no", { status: 401 }) });
  await assert.rejects(createBluesky(deps, { handle: "a.example", appPassword: "wrong" }).search("x y", options), /answered 401/);
  assert.equal(calls.length, 1);
});

test("Bluesky: likers, reposters and repliers are returned as named people", async () => {
  const { deps } = fakeFetch({
    "https://public.api.bsky.app/xrpc/app.bsky.feed.getLikes": { likes: [{ createdAt: "2026-11-15T12:00:00Z", actor: { handle: "liker.bsky.social", displayName: "Liker", description: "Ops lead. https://ops.example" } }] },
    "https://public.api.bsky.app/xrpc/app.bsky.feed.getRepostedBy": () => new Response("forbidden", { status: 403 }),
    "https://api.bsky.app/xrpc/app.bsky.feed.getRepostedBy": { repostedBy: [{ handle: "booster.example" }] },
    "https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread": { thread: { replies: [{ post: blueskyReplyPost }, { post: { uri: "at://x/y/z", author: {}, record: {} } }] } },
  });
  const found = await createBluesky(deps).engagements!({ externalId: blueskyPost.uri, url: "x" }, { limit: 100 });
  assert.deepEqual(
    found.map((item) => [item.kind, item.actor.handle]),
    [
      ["like", "liker.bsky.social"],
      ["repost", "booster.example"],
      ["reply", "sam.bsky.social"],
    ],
  );
  assert.equal(found[0]!.actor.website, "https://ops.example");
  assert.equal(found[2]!.text, "Same question here");
  assert.equal(found[2]!.url, "https://bsky.app/profile/sam.bsky.social/post/3kreply");
  assert.equal(found[2]!.externalId, blueskyReplyPost.uri);
});

// ---------- Stack Exchange ----------

test("Stack Exchange: searches every site, skips deleted users, and honours the backoff field", async () => {
  const slept: number[] = [];
  const { deps, calls } = fakeFetch({
    "https://api.stackexchange.com/2.3/search/advanced": (url) =>
      url.searchParams.get("site") === "softwarerecs"
        ? {
            backoff: 7,
            items: [
              { question_id: 11, title: "CRM for a &quot;tiny&quot; team", body: "<p>Looking for a <b>CRM</b></p>", link: "https://softwarerecs.stackexchange.com/q/11", creation_date: 1794300000, owner: { user_id: 5, display_name: "Mustafa A", link: "https://softwarerecs.stackexchange.com/users/5", user_type: "registered" } },
              { question_id: 12, title: "gone", body: "x", link: "https://x", creation_date: 1794300001, owner: { display_name: "user123", user_type: "does_not_exist" } },
            ],
          }
        : { items: [{ question_id: 21, title: "CRM API", body: "<p>code</p>", link: "https://stackoverflow.com/q/21", creation_date: 1794300500, owner: { user_id: 9, display_name: "Dev", link: "https://stackoverflow.com/users/9" } }] },
    "https://api.stackexchange.com/2.3/users/5": { items: [{ website_url: "https://mustafa.example", location: "Lahore" }] },
  });
  const source = createStackExchange({ ...deps, sleep: async (ms) => void slept.push(ms) }, { sites: ["softwarerecs", "stackoverflow"], key: "app-key" });
  const posts = await source.search("crm", options);

  const first = new URL(calls[0]!.url);
  assert.equal(first.searchParams.get("q"), '"crm"');
  assert.equal(first.searchParams.get("sort"), "creation");
  assert.equal(first.searchParams.get("fromdate"), String(since.getTime() / 1000 + 1));
  assert.equal(first.searchParams.get("key"), "app-key");
  assert.equal(slept.length, 1, "paused before the second site because the first asked for a backoff");
  assert.ok(slept[0]! > 6000 && slept[0]! <= 7000);

  assert.deepEqual(posts.map((item) => item.externalId), ["stackoverflow/21", "softwarerecs/11"], "newest first, deleted user dropped");
  assert.equal(posts[1]!.title, 'CRM for a "tiny" team');
  assert.equal(posts[1]!.text, "Looking for a CRM");
  assert.deepEqual(posts[1]!.author, { handle: "5@softwarerecs", name: "Mustafa A", url: "https://softwarerecs.stackexchange.com/users/5" });
  assert.deepEqual(await source.profile!(posts[1]!.author), { bio: "Lahore", website: "https://mustafa.example" });
  assert.equal(source.limits.searchCost, 2);
  assert.equal(source.limits.searchesPerDay, 8000);
  assert.equal(createStackExchange(deps, { sites: ["softwarerecs"] }).limits.searchesPerDay, 230, "keyless quota is 300 a day in total");
});

test("Stack Exchange: an error body is an error even with HTTP 200", async () => {
  const { deps } = fakeFetch({ "https://api.stackexchange.com/": { error_id: 502, error_name: "throttle_violation" } });
  await assert.rejects(createStackExchange(deps, { sites: ["softwarerecs"] }).search("crm", options), /throttle_violation/);
});

// ---------- Lemmy ----------

test("Lemmy: searches posts and comments, drops bots, deleted items and old posts", async () => {
  const creator = { name: "pat", actor_id: "https://lemmy.world/u/pat", display_name: "Pat", bio: "I run https://pat.example" };
  const { deps, calls } = fakeFetch({
    "https://lemmy.world/api/v3/search": (url) =>
      url.searchParams.get("type_") === "Posts"
        ? {
            posts: [
              { post: { ap_id: "https://lemmy.world/post/1", name: "Which CRM?", body: "Need a CRM", published: "2026-11-15T10:00:00.123456Z" }, creator, community: { name: "smallbusiness" } },
              { post: { ap_id: "https://lemmy.world/post/2", name: "old", body: "crm", published: "2026-11-01T10:00:00Z" }, creator, community: { name: "x" } },
              { post: { ap_id: "https://lemmy.world/post/3", name: "bot", body: "crm", published: "2026-11-15T10:00:00Z" }, creator: { ...creator, bot_account: true }, community: { name: "x" } },
              { post: { ap_id: "https://lemmy.world/post/4", name: "deleted", body: "crm", published: "2026-11-15T10:00:00Z", deleted: true }, creator, community: { name: "x" } },
            ],
          }
        : { comments: [{ comment: { ap_id: "https://lemmy.world/comment/9", content: "We left our CRM", published: "2026-11-15T12:00:00" }, creator: { name: "lee", actor_id: "https://other.example/u/lee" }, post: { name: "Which CRM?", ap_id: "https://lemmy.world/post/1" }, community: { name: "smallbusiness" } }] },
  });
  const posts = await createLemmy(deps, { instances: ["lemmy.world"] }).search("crm", options);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0]!.url).searchParams.get("sort"), "New");
  assert.deepEqual(posts.map((item) => [item.kind, item.externalId]), [
    ["comment", "https://lemmy.world/comment/9"],
    ["post", "https://lemmy.world/post/1"],
  ]);
  assert.deepEqual(posts[1]!.author, { handle: "pat@lemmy.world", name: "Pat", url: "https://lemmy.world/u/pat", bio: "I run https://pat.example", website: "https://pat.example" });
  assert.equal(posts[0]!.author.handle, "lee@other.example");
  assert.equal(posts[0]!.postedAt.toISOString(), "2026-11-15T12:00:00.000Z", "a time without a zone is UTC");
  assert.equal(posts[0]!.parentExternalId, "https://lemmy.world/post/1");
  assert.equal(posts[1]!.community, "smallbusiness");
});

// ---------- Mastodon ----------

test("Mastodon: reads the hashtag timeline and leaves alone bots and people who opt out of indexing", async () => {
  assert.equal(keywordToHashtag("Sales Automation"), "salesautomation");
  assert.equal(keywordToHashtag("c++"), "c");
  const account = (acct: string, extra: object = {}) => ({ acct, display_name: acct, url: `https://m.example/@${acct}`, note: "<p>Hello</p>", fields: [], ...extra });
  const status = (id: string, acct: object, extra: object = {}) => ({ id, created_at: "2026-11-15T10:00:00.000Z", url: `https://m.example/@x/${id}`, content: "<p>Need a <a>#<span>crm</span></a></p>", visibility: "public", account: acct, ...extra });
  const { deps, calls } = fakeFetch({
    "https://m.example/api/v1/timelines/tag/crm": [
      status("1", account("ann", { fields: [{ name: "Site", value: '<a href="https://ann.example">https://ann.example</a>' }] })),
      status("2", account("robot", { bot: true })),
      status("3", account("private", { noindex: true })),
      status("4", account("tagged", { note: "<p>dev #nobot</p>" })),
      status("5", account("quiet"), { visibility: "unlisted" }),
      status("6", account("booster"), { reblog: { id: "1" } }),
      status("7", account("remote@other.example"), { created_at: "2026-11-01T00:00:00.000Z" }),
    ],
    "https://m.example/api/v1/statuses/1/favourited_by": [account("fan"), account("robot", { bot: true })],
    "https://m.example/api/v1/statuses/1/reblogged_by": [account("far@other.example")],
    "https://m.example/api/v1/statuses/1/context": {
      descendants: [
        { id: "8", in_reply_to_id: "1", visibility: "public", created_at: "2026-11-15T11:00:00Z", url: "https://m.example/@r/8", content: "<p>Try X</p>", account: account("replier") },
        { id: "9", in_reply_to_id: "8", visibility: "public", content: "<p>nested</p>", account: account("deep") },
      ],
    },
  });
  const source = createMastodon(deps, { instances: ["m.example"] });
  const posts = await source.search("crm", options);
  assert.ok(calls[0]!.url.endsWith("/api/v1/timelines/tag/crm?limit=40"));
  assert.deepEqual(posts.map((item) => item.externalId), ["m.example/1"]);
  assert.deepEqual(posts[0]!.author, { handle: "ann@m.example", name: "ann", url: "https://m.example/@ann", bio: "Hello", website: "https://ann.example" });
  assert.equal(posts[0]!.text, "Need a #crm");

  const found = await source.engagements!({ externalId: "m.example/1", url: "x" }, { limit: 100 });
  assert.deepEqual(found.map((item) => [item.kind, item.actor.handle]), [
    ["like", "fan@m.example"],
    ["repost", "far@other.example"],
    ["reply", "replier@m.example"],
  ]);
  assert.deepEqual(await source.engagements!({ externalId: "evil.example/1", url: "x" }, { limit: 10 }), [], "never calls an instance that is not configured");
});

// ---------- YouTube ----------

test("YouTube: finds videos, reads their comments, and treats disabled comments as empty", async () => {
  const { deps, calls } = fakeFetch({
    "https://www.googleapis.com/youtube/v3/search": {
      items: [
        { id: { videoId: "vid1" }, snippet: { title: "Top 5 CRMs &amp; why", description: "A review", channelId: "UCchan", channelTitle: "Reviewer", publishedAt: "2026-11-15T10:00:00Z" } },
        { id: { channelId: "UCx" }, snippet: {} },
      ],
    },
    "https://www.googleapis.com/youtube/v3/commentThreads": (url) =>
      url.searchParams.get("videoId") === "vid1"
        ? { items: [{ snippet: { topLevelComment: { id: "c1", snippet: { textDisplay: "Which one works for a 5 person agency?", authorDisplayName: "@buyer", authorChannelUrl: "http://www.youtube.com/@buyer", authorChannelId: { value: "UCbuyer" }, publishedAt: "2026-11-15T12:00:00Z" } } } }, { snippet: { topLevelComment: { id: "c2", snippet: { textDisplay: "no channel" } } } }] }
        : new Response("commentsDisabled", { status: 403 }),
  });
  const source = createYouTube(deps, { apiKey: "yt-key" });
  const posts = await source.search("crm", options);
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("order"), "date");
  assert.equal(url.searchParams.get("publishedAfter"), since.toISOString());
  assert.equal(url.searchParams.get("key"), "yt-key");
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.title, "Top 5 CRMs & why");
  assert.equal(posts[0]!.url, "https://www.youtube.com/watch?v=vid1");

  const comments = await source.engagements!(posts[0]!, { limit: 100 });
  assert.equal(comments.length, 1);
  assert.deepEqual(comments[0]!.actor, { handle: "UCbuyer", name: "@buyer", url: "http://www.youtube.com/@buyer" });
  assert.equal(comments[0]!.url, "https://www.youtube.com/watch?v=vid1&lc=c1");
  assert.deepEqual(await source.engagements!({ externalId: "vid2", url: "x" }, { limit: 100 }), []);
  assert.equal(source.followEveryPost, true);
  assert.equal(source.limits.hardRetentionDays, 30);
  assert.equal(source.limits.searchesPerDay, 90, "stays under YouTube's 100 searches a day");
});

// ---------- which sources run ----------

const base = { DATABASE_URL: "postgres://x", SCOUT_SIGNALS_SECRET: "s".repeat(32) };

test("the five key-free sources run by default; YouTube only with a key", () => {
  const { deps } = fakeFetch({});
  assert.deepEqual(buildSources(loadConfig(base), deps).map((source) => source.name), ["hackernews", "bluesky", "stackexchange", "lemmy", "mastodon"]);
  assert.deepEqual(
    buildSources(loadConfig({ ...base, YOUTUBE_API_KEY: "k" }), deps).map((source) => source.name),
    ["hackernews", "bluesky", "stackexchange", "lemmy", "mastodon", "youtube"],
  );
  assert.deepEqual(buildSources(loadConfig({ ...base, SOURCES: "bluesky, hackernews" }), deps).map((source) => source.name), ["hackernews", "bluesky"]);
  assert.deepEqual(buildSources(loadConfig({ ...base, LEMMY_INSTANCES: "", STACKEXCHANGE_SITES: "", MASTODON_INSTANCES: "" }), deps).map((source) => source.name), ["hackernews", "bluesky"]);
  assert.throws(() => buildSources(loadConfig({ ...base, SOURCES: "reddit" }), deps), /unknown source "reddit"/);
  assert.throws(() => buildSources(loadConfig({ ...base, SOURCES: "youtube" }), deps), /not configured/);
});

test("configuration is checked at startup", () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ ...base, SCOUT_SIGNALS_SECRET: "short" }), /at least 32/);
  assert.throws(() => loadConfig({ ...base, DB_SCHEMA: "bad;drop" }), /DB_SCHEMA/);
  assert.throws(() => loadConfig({ ...base, BLUESKY_HANDLE: "a.example" }), /both BLUESKY_HANDLE and BLUESKY_APP_PASSWORD/);
  assert.throws(() => loadConfig({ ...base, LEMMY_INSTANCES: "https://lemmy.world/" }), /host names/);
  assert.throws(() => loadConfig({ ...base, MAX_POSTS_PER_KEYWORD: "1000" }), /MAX_POSTS_PER_KEYWORD/);
  const config = loadConfig(base);
  assert.equal(config.schema, "signals");
  assert.equal(config.lookbackDays, 7);
  assert.equal(config.collectOnTimer, true);
  assert.equal(loadConfig({ ...base, COLLECT_ON_TIMER: "false" }).collectOnTimer, false);
});
