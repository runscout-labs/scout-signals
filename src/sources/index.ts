import type { Config } from "../config.ts";
import { ConfigError } from "../config.ts";
import { createBluesky } from "./bluesky.ts";
import { createHackerNews } from "./hackernews.ts";
import { createLemmy } from "./lemmy.ts";
import { createMastodon } from "./mastodon.ts";
import { createStackExchange } from "./stackexchange.ts";
import type { Source, SourceDeps } from "./types.ts";
import { createYouTube } from "./youtube.ts";

export const SOURCE_NAMES = ["hackernews", "bluesky", "stackexchange", "lemmy", "mastodon", "youtube"] as const;

type SourceConfig = Pick<Config, "sources" | "bluesky" | "youtubeApiKey" | "stackExchange" | "lemmyInstances" | "mastodonInstances">;

/**
 * The sources this deployment runs. Hacker News, Bluesky, Stack Exchange,
 * Lemmy and Mastodon need nothing. YouTube runs once it has an API key.
 * SOURCES can narrow the list.
 */
export function buildSources(config: SourceConfig, deps: SourceDeps): Source[] {
  const available: Source[] = [createHackerNews(deps), createBluesky(deps, config.bluesky)];
  if (config.stackExchange.sites.length) available.push(createStackExchange(deps, config.stackExchange));
  if (config.lemmyInstances.length) available.push(createLemmy(deps, { instances: config.lemmyInstances }));
  if (config.mastodonInstances.length) available.push(createMastodon(deps, { instances: config.mastodonInstances }));
  if (config.youtubeApiKey) available.push(createYouTube(deps, { apiKey: config.youtubeApiKey }));

  if (!config.sources.length) return available;
  for (const name of config.sources) {
    if (!(SOURCE_NAMES as readonly string[]).includes(name)) throw new ConfigError(`SOURCES has an unknown source "${name}"`);
    if (!available.some((source) => source.name === name)) {
      throw new ConfigError(`SOURCES lists "${name}" but it is not configured (it needs its key or instances)`);
    }
  }
  return available.filter((source) => config.sources.includes(source.name));
}
