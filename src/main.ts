import { randomUUID } from "node:crypto";
import { backfillWatch, collectOnce, type CollectorDeps } from "./collector.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { connect } from "./db.ts";
import { createHttpServer } from "./http.ts";
import { createJudge } from "./judge.ts";
import { log } from "./log.ts";
import { buildSources } from "./sources/index.ts";
import type { FetchLike } from "./sources/types.ts";
import { createStore } from "./store.ts";

async function main() {
  const config = loadConfig();
  const db = connect(config.databaseUrl, config.databaseMaxConnections);
  const store = createStore(db, config.schema);
  await store.migrate();

  const network = { fetch: fetch as unknown as FetchLike, userAgent: config.userAgent };
  const sources = buildSources(config, network);
  const judge = config.llm.apiKey ? createJudge(network, { apiKey: config.llm.apiKey, baseUrl: config.llm.baseUrl, model: config.llm.model }) : undefined;
  const collector: CollectorDeps = { store, sources, settings: config, judge };
  const holder = randomUUID();

  let running: Promise<unknown> | null = null;
  const collect = async () => {
    const run = collectOnce(collector, holder);
    running = run.catch(() => undefined);
    const stats = await run;
    if (stats) {
      const totals = Object.values(stats.sources).reduce(
        (sum, source) => ({ searches: sum.searches + source.searches, signals: sum.signals + source.signals, failed: sum.failed + source.failed }),
        { searches: 0, signals: 0, failed: 0 },
      );
      if (totals.searches || totals.signals) log("info", "collection cycle finished", { watches: stats.watches, ...totals });
    }
    return stats;
  };

  const server = createHttpServer({
    sharedSecret: config.sharedSecret,
    store,
    sources,
    collect,
    backfill: (watch, now) => backfillWatch(collector, watch, now),
  });
  server.listen(config.port, () => log("info", "scout-signals listening", { port: config.port, sources: sources.map((source) => source.name), aiCheck: judge ? judge.model : "off" }));

  const timer = config.collectOnTimer
    ? setInterval(() => {
        collect().catch((error) => log("error", "collection cycle failed", { error }));
      }, config.tickSeconds * 1000)
    : null;

  const shutdown = async (signal: string) => {
    log("info", "shutting down", { signal });
    if (timer) clearInterval(timer);
    server.close();
    // Give a running cycle a moment to reach a clean stop before the pool closes.
    await Promise.race([running ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await db.close().catch(() => undefined);
    process.exitCode = 0;
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error) => {
  log("error", error instanceof ConfigError ? "bad configuration" : "startup failed", { error });
  process.exitCode = 1;
});
