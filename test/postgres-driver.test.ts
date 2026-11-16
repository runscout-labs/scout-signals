import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { backfillWatch, runCycle } from "../src/collector.ts";
import { connect } from "../src/db.ts";
import { createStore } from "../src/store.ts";
import { ASKING, fakeSource, post, settings } from "./support/fakes.ts";

/**
 * The other tests talk to the in-process database directly. This one goes
 * through the real `pg` driver over a socket, the way production reaches
 * Supabase, so parameter types (arrays, timestamps, JSON) are proven there too.
 */
test("the whole flow works through the pg driver", async () => {
  const pglite = await PGlite.create();
  const server = new PGLiteSocketServer({ db: pglite, port: 54329, host: "127.0.0.1" });
  await server.start();
  const db = connect("postgres://postgres@127.0.0.1:54329/postgres", 1);
  try {
    const store = createStore(db, "signals_driver");
    await store.migrate();
    await store.migrate();
    await store.ping();

    const now = new Date();
    const watch = await store.upsertWatch({ workspaceId: "ws1", campaignId: "c1", keywords: ["crm", "sales automation"], excludeKeywords: ["real estate"], sources: [], enabled: true }, now);
    assert.deepEqual(watch.keywords, ["crm", "sales automation"]);
    assert.deepEqual(watch.excludeKeywords, ["real estate"]);
    assert.equal(watch.createdAt, now.toISOString());

    const source = fakeSource("bluesky", { engagements: true, profile: true, limits: { searchesPerDay: 10, readsPerDay: 10 } });
    const asked = post({ now, text: ASKING, author: { handle: "asker", name: "Asker" } });
    source.posts = [asked, post({ now, text: `${ASKING} For a real estate team.` })];
    source.engagementsByPost.set(asked.externalId, [{ kind: "like", actor: { handle: "liker" }, occurredAt: now }]);
    const deps = { store, sources: [source], settings, sleep: async () => undefined, quiet: true };

    const stats = await runCycle(deps);
    assert.equal(stats.sources.bluesky!.postsNew, 2);
    assert.equal(stats.sources.bluesky!.failed, 0);
    assert.deepEqual(stats.sources.bluesky!.errors, []);

    const { signals, next } = await store.listSignals({ workspaceId: "ws1", limit: 1 });
    assert.equal(signals.length, 1);
    assert.match(next!, /^\d{4}-.*Z\|[0-9a-f]{32}$/);
    const rest = await store.listSignals({ workspaceId: "ws1", limit: 10, before: next! });
    const all = [...signals, ...rest.signals];
    assert.deepEqual(all.map((signal) => signal.person.handle).sort(), ["asker", "liker"]);
    const author = all.find((signal) => signal.person.handle === "asker")!;
    assert.equal(author.person.bio, "Founder at asker Ltd");
    assert.equal(author.occurredAt, asked.postedAt.toISOString());
    assert.equal(all.find((signal) => signal.person.handle === "liker")!.occurredAt, now.toISOString());

    assert.equal(await store.updateSignalStatus(author.id, "ws1", "contacted", new Date()), true);
    assert.equal((await store.listSignals({ workspaceId: "ws1", status: "contacted", since: new Date(now.getTime() - 1000), minScore: 40, source: "bluesky", campaignId: "c1", limit: 5 })).signals.length, 1);

    const other = await store.upsertWatch({ workspaceId: "ws2", campaignId: "c2", keywords: ["crm"], excludeKeywords: [], sources: ["bluesky"], enabled: true }, new Date());
    assert.equal(await backfillWatch(deps, other, new Date()), 2);

    const summary = await store.stats(new Date());
    assert.equal(summary.requestsToday["bluesky:search"], 2);
    assert.equal(summary.lastRun!.stats.sources.bluesky.postsNew, 2, "run stats round-trip through jsonb");
    assert.equal((await store.cursors()).get("bluesky\ncrm")!.lastSeenAt!.toISOString(), asked.postedAt.toISOString());

    assert.deepEqual(await store.addOptOut("*", "asker", new Date()), { deletedPosts: 1, deletedEngagements: 0 });
    assert.equal(await store.acquireLease("collector", "a", new Date(), 60), true);
    assert.equal(await store.acquireLease("collector", "b", new Date(), 60), false);
    assert.equal(await store.deleteWatch("ws2", "c2"), true);
    assert.equal(await store.deleteOldData(new Date(Date.now() + 40 * 86_400_000), 30, [{ source: "bluesky", days: 30 }]), 1);
  } finally {
    await db.close();
    await server.stop().catch(() => undefined);
    await pglite.close();
  }
});
