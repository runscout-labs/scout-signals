export type Config = {
  port: number;
  databaseUrl: string;
  databaseMaxConnections: number;
  schema: string;
  sharedSecret: string;
  userAgent: string;
  /** Source names to run. Empty = every source that is configured. */
  sources: string[];
  collectOnTimer: boolean;
  tickSeconds: number;
  /** A keyword is searched again on a source after this long. */
  collectIntervalMinutes: number;
  /** How far back the first search for a keyword looks. */
  lookbackDays: number;
  maxPostsPerKeyword: number;
  /** A post is re-checked for new likes and replies for this long. */
  followDays: number;
  maxEngagementsPerPost: number;
  maxFollowedPostsPerCycle: number;
  maxProfilesPerSearch: number;
  /** Raw posts without a kept signal are deleted after this long. */
  retentionDays: number;
  /** Below this score nothing becomes a signal. */
  minSignalScore: number;
  /** The AI intent check. Off without an API key. */
  llm: { apiKey?: string; baseUrl: string; model: string };
  /** Most calls to the intent model per UTC day. */
  llmDailyRequests: number;
  bluesky: { handle?: string; appPassword?: string; service?: string };
  youtubeApiKey?: string;
  stackExchange: { key?: string; sites: string[] };
  lemmyInstances: string[];
  mastodonInstances: string[];
};

export class ConfigError extends Error {}

function list(value: string | undefined, fallback: string[]) {
  if (value === undefined) return fallback;
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function hosts(name: string, value: string | undefined, fallback: string[]) {
  const items = list(value, fallback);
  for (const item of items) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(item)) throw new ConfigError(`${name} must be host names like "lemmy.world", got "${item}"`);
  }
  return items;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new ConfigError(`${name} is not set`);
    return value;
  };
  const optional = (name: string) => env[name]?.trim() || undefined;
  const number = (name: string, fallback: number, min: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };

  const sharedSecret = required("SCOUT_SIGNALS_SECRET");
  if (sharedSecret.length < 32) throw new ConfigError("SCOUT_SIGNALS_SECRET must be at least 32 characters");
  const schema = optional("DB_SCHEMA") ?? "signals";
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(schema)) throw new ConfigError("DB_SCHEMA must be a simple lower-case name");

  const blueskyHandle = optional("BLUESKY_HANDLE");
  const blueskyPassword = optional("BLUESKY_APP_PASSWORD");
  if (Boolean(blueskyHandle) !== Boolean(blueskyPassword)) {
    throw new ConfigError("Set both BLUESKY_HANDLE and BLUESKY_APP_PASSWORD, or neither");
  }

  return {
    port: number("PORT", 10000, 1, 65535),
    databaseUrl: required("DATABASE_URL"),
    databaseMaxConnections: number("DATABASE_MAX_CONNECTIONS", 3, 1, 20),
    schema,
    sharedSecret,
    userAgent: `scout-signals/0.1 (+${optional("CONTACT_URL") ?? "https://runscout.app"})`,
    sources: list(env.SOURCES, []),
    collectOnTimer: (optional("COLLECT_ON_TIMER") ?? "true") !== "false",
    tickSeconds: number("TICK_SECONDS", 300, 10, 3600),
    collectIntervalMinutes: number("COLLECT_INTERVAL_MINUTES", 180, 5, 24 * 60),
    lookbackDays: number("LOOKBACK_DAYS", 7, 1, 30),
    maxPostsPerKeyword: number("MAX_POSTS_PER_KEYWORD", 50, 1, 100),
    followDays: number("FOLLOW_DAYS", 3, 0, 14),
    maxEngagementsPerPost: number("MAX_ENGAGEMENTS_PER_POST", 100, 1, 100),
    maxFollowedPostsPerCycle: number("MAX_FOLLOWED_POSTS_PER_CYCLE", 40, 0, 500),
    maxProfilesPerSearch: number("MAX_PROFILES_PER_SEARCH", 10, 0, 50),
    retentionDays: number("RETENTION_DAYS", 30, 1, 365),
    minSignalScore: number("MIN_SIGNAL_SCORE", 40, 0, 100),
    llm: {
      apiKey: optional("LLM_API_KEY"),
      baseUrl: optional("LLM_BASE_URL") ?? "https://openrouter.ai/api/v1",
      model: optional("LLM_MODEL") ?? "openrouter/free",
    },
    llmDailyRequests: number("LLM_DAILY_REQUESTS", 300, 0, 100_000),
    bluesky: { handle: blueskyHandle, appPassword: blueskyPassword, service: optional("BLUESKY_SERVICE") },
    youtubeApiKey: optional("YOUTUBE_API_KEY"),
    stackExchange: {
      key: optional("STACKEXCHANGE_KEY"),
      sites: list(env.STACKEXCHANGE_SITES, ["softwarerecs", "stackoverflow", "webapps"]),
    },
    lemmyInstances: hosts("LEMMY_INSTANCES", env.LEMMY_INSTANCES, ["lemmy.world"]),
    mastodonInstances: hosts("MASTODON_INSTANCES", env.MASTODON_INSTANCES, ["mastodon.social"]),
  };
}
