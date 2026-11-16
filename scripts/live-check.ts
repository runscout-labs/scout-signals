/**
 * Runs the real collector against the real networks, with a throwaway
 * in-process database, and prints what came back. Nothing is written anywhere
 * else. Use it to check that every source still answers:
 *
 *   npm run live-check                       # default keywords
 *   npm run live-check -- "crm" "helpdesk"   # your own
 *
 * Optional sources join in when their settings are in the environment
 * (YOUTUBE_API_KEY, MASTODON_INSTANCES, BLUESKY_HANDLE + BLUESKY_APP_PASSWORD).
 */
import { writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { runCycle } from "../src/collector.ts";
import { loadConfig } from "../src/config.ts";
import { createJudge } from "../src/judge.ts";
import { buildSources } from "../src/sources/index.ts";
import type { FetchLike } from "../src/sources/types.ts";
import { createStore, type Db } from "../src/store.ts";
import { truncate } from "../src/text.ts";

const args = process.argv.slice(2);
const reportPath = args.find((arg) => arg.startsWith("--report="))?.slice("--report=".length);
const keywords = args.filter((arg) => !arg.startsWith("--"));
if (!keywords.length) keywords.push("crm", "project management", "alternative to");

const config = loadConfig({ DATABASE_URL: "in-process", SCOUT_SIGNALS_SECRET: "x".repeat(32), ...process.env });
const calls: Record<string, { requests: number; failures: number; ms: number }> = {};
const countingFetch: FetchLike = async (url, init) => {
  const host = new URL(url).host;
  const entry = (calls[host] ??= { requests: 0, failures: 0, ms: 0 });
  const started = Date.now();
  entry.requests++;
  try {
    const response = await (fetch as unknown as FetchLike)(url, init);
    if (!response.ok) entry.failures++;
    return response;
  } catch (error) {
    entry.failures++;
    throw error;
  } finally {
    entry.ms += Date.now() - started;
  }
};

const pglite = await PGlite.create();
const db: Db = {
  query: async <Row>(sql: string, params: unknown[] = []) => ({ rows: (await pglite.query(sql, params)).rows as Row[] }),
  exec: async (sql) => void (await pglite.exec(sql)),
  close: () => pglite.close(),
};
const store = createStore(db, "signals");
await store.migrate();
const sources = buildSources(config, { fetch: countingFetch, userAgent: config.userAgent });
const judge = config.llm.apiKey ? createJudge({ fetch: countingFetch, userAgent: config.userAgent }, { apiKey: config.llm.apiKey, baseUrl: config.llm.baseUrl, model: config.llm.model }) : undefined;
await store.upsertWatch({ workspaceId: "live-check", campaignId: "live-check", keywords: keywords.map((keyword) => keyword.toLowerCase()), excludeKeywords: [], sources: [], enabled: true }, new Date());

const lines: string[] = [];
const say = (line = "") => {
  lines.push(line);
  console.log(line);
};

const started = Date.now();
const first = await runCycle({ store, sources, settings: config, judge, quiet: true });
// A second cycle straight away must find nothing due and add nothing.
const second = await runCycle({ store, sources, settings: config, judge, quiet: true });
const seconds = ((Date.now() - started) / 1000).toFixed(1);

say(`# Live check, ${new Date().toISOString()}`);
say();
say(`Keywords: ${keywords.map((keyword) => `"${keyword}"`).join(", ")}. Look-back ${config.lookbackDays} days, cap ${config.maxPostsPerKeyword} posts per keyword. Took ${seconds}s.`);
say();
say(`AI intent check: ${judge ? judge.model : "off (no LLM_API_KEY)"}.`);
say();
say("| Source | Searches | Failed | Posts matched | AI read | AI turned down | Signals | Posts followed | Engager signals | Result |");
say("|---|---|---|---|---|---|---|---|---|---|");
let allOk = true;
for (const source of sources) {
  const stats = first.sources[source.name]!;
  const again = second.sources[source.name]!;
  const ok = stats.failed === 0 && stats.errors.length === 0 && stats.searches === keywords.length;
  const repeatOk = again.searches === 0 && again.postsNew === 0 && again.signals === 0;
  if (!ok || !repeatOk) allOk = false;
  const result = !ok ? `FAILED: ${truncate(stats.errors[0] ?? "did not search every keyword", 120)}` : !repeatOk ? "FAILED: second cycle was not empty" : "OK";
  say(`| ${source.label} | ${stats.searches} | ${stats.failed} | ${stats.postsFound} | ${stats.aiChecked} | ${stats.aiRejected} | ${stats.signals - stats.engagementsNew} | ${stats.postsFollowed} | ${stats.engagementsNew} | ${result} |`);
}
say();
say("Requests made:");
for (const [host, entry] of Object.entries(calls).sort()) {
  say(`- ${host}: ${entry.requests} requests, ${entry.failures} failed, avg ${Math.round(entry.ms / entry.requests)} ms`);
}

const { signals } = await store.listSignals({ workspaceId: "live-check", limit: 200 });
say();
say(`Signals: ${signals.length}. Strongest two per source:`);
for (const source of sources) {
  const top = signals.filter((signal) => signal.source === source.name).sort((a, b) => b.score - a.score).slice(0, 2);
  say();
  say(`**${source.label}**${top.length ? "" : ": none this run"}`);
  for (const signal of top) {
    const words = (signal.text || signal.post.title || "").replace(/\s+/g, " ");
    say(`- score ${signal.score}, ${signal.kind}, keyword "${signal.keyword}": ${signal.reason}`);
    say(`  - ${signal.url}`);
    say(`  - "${truncate(words, 160)}"`);
  }
}
await db.close();

if (reportPath) writeFileSync(reportPath, `${lines.join("\n")}\n`);
if (!allOk) process.exitCode = 1;
