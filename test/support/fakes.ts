import type { CollectorSettings } from "../../src/collector.ts";
import type { FetchLike, FoundEngagement, FoundPost, Source, SourceDeps, SourceLimits } from "../../src/sources/types.ts";

export const settings: CollectorSettings = {
  collectIntervalMinutes: 180,
  lookbackDays: 7,
  maxPostsPerKeyword: 50,
  followDays: 3,
  maxEngagementsPerPost: 100,
  maxFollowedPostsPerCycle: 40,
  maxProfilesPerSearch: 10,
  retentionDays: 30,
  minSignalScore: 40,
  llmDailyRequests: 100,
};

export const ASKING = "Can anyone recommend a good CRM for a small agency? We have outgrown spreadsheets.";
export const CHATTER = "Our CRM rollout went live on Tuesday and the whole office had cake to celebrate it.";
export const PROMO = "We just launched our new CRM for agencies, sign up free today and tell your friends.";

let counter = 0;
export function post(overrides: Partial<FoundPost> & { minutesAgo?: number; now?: Date } = {}): FoundPost {
  counter++;
  const { minutesAgo = 60, now = NOW, ...rest } = overrides;
  return {
    externalId: `p${counter}`,
    kind: "post",
    url: `https://example.test/p${counter}`,
    text: ASKING,
    author: { handle: `user${counter}` },
    postedAt: new Date(now.getTime() - minutesAgo * 60_000),
    ...rest,
  };
}

export const NOW = new Date("2026-11-16T12:00:00.000Z");

export type FakeSource = Source & {
  posts: FoundPost[];
  engagementsByPost: Map<string, FoundEngagement[]>;
  searchCalls: { keyword: string; since: Date; limit: number }[];
  engagementCalls: string[];
  profileCalls: string[];
  failSearch: Error | null;
};

/** A source that answers from a list, like a real network would: newer than `since`, newest first, capped. */
export function fakeSource(name: string, options: { limits?: Partial<SourceLimits>; engagements?: boolean; profile?: boolean; followEveryPost?: boolean } = {}): FakeSource {
  const source: FakeSource = {
    name,
    label: name,
    shows: { likers: Boolean(options.engagements), reposters: Boolean(options.engagements), replies: Boolean(options.engagements) },
    followEveryPost: options.followEveryPost,
    limits: { searchCost: 1, ...options.limits },
    posts: [],
    engagementsByPost: new Map(),
    searchCalls: [],
    engagementCalls: [],
    profileCalls: [],
    failSearch: null,
    async search(keyword, { since, limit }) {
      source.searchCalls.push({ keyword, since, limit });
      if (source.failSearch) throw source.failSearch;
      return source.posts
        .filter((item) => item.postedAt > since)
        .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())
        .slice(0, limit);
    },
  };
  if (options.engagements) {
    source.engagements = async (found) => {
      source.engagementCalls.push(found.externalId);
      return source.engagementsByPost.get(found.externalId) ?? [];
    };
  }
  if (options.profile) {
    source.profile = async (author) => {
      source.profileCalls.push(author.handle);
      return { bio: `Founder at ${author.handle} Ltd`, website: `https://${author.handle}.example` };
    };
  }
  return source;
}

export type Recorded = { url: string; method: string; headers: Record<string, string>; body?: string };

/** A fetch that answers from a table of URL prefixes. Unknown URLs fail loudly. */
type RouteFn = (url: URL, call: Recorded) => unknown;

export function fakeFetch(routes: Record<string, object | RouteFn>) {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call: Recorded = { url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body };
    calls.push(call);
    const key = Object.keys(routes)
      .filter((prefix) => url.startsWith(prefix))
      .sort((a, b) => b.length - a.length)[0];
    if (!key) return { ok: false, status: 404, headers: { get: () => null }, text: async () => "not found" };
    const route = routes[key];
    const result = typeof route === "function" ? (route as RouteFn)(new URL(url), call) : route;
    if (result instanceof Response) {
      return { ok: result.ok, status: result.status, headers: result.headers, text: () => result.text() };
    }
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(result) };
  };
  const deps: SourceDeps = { fetch, userAgent: "scout-signals-test", sleep: async () => undefined };
  return { deps, calls };
}
