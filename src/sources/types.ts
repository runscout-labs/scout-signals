/** A person as the network shows them. Only what they made public themselves. */
export type Author = {
  /** Stable id on that network (username, handle, channel id). */
  handle: string;
  name?: string;
  url?: string;
  bio?: string;
  /** A site the person linked on their own profile. */
  website?: string;
};

export type FoundPost = {
  /** Id that is unique within the source. */
  externalId: string;
  kind: "post" | "comment";
  url: string;
  title?: string;
  text: string;
  author: Author;
  postedAt: Date;
  /** Forum, site or community it was posted in, when the network has them. */
  community?: string;
  parentExternalId?: string;
};

export type FoundEngagement = {
  kind: "like" | "repost" | "reply";
  actor: Author;
  occurredAt?: Date;
  /** Replies only. */
  externalId?: string;
  text?: string;
  url?: string;
};

export type SearchOptions = {
  /** Only posts newer than this. */
  since: Date;
  /** At most this many posts, newest first. */
  limit: number;
};

export type SourceLimits = {
  /** Requests one search call makes (for example one per site). */
  searchCost: number;
  /** Search requests allowed per UTC day; undefined = no daily cap. */
  searchesPerDay?: number;
  /** Other requests (profiles, likes, comments) allowed per UTC day. */
  readsPerDay?: number;
  /** A keyword is searched at most this often. */
  minSearchIntervalMinutes?: number;
  /** Raw data must be gone after this many days, whatever happened to it. */
  hardRetentionDays?: number;
};

/** One network. Adding a network means writing one of these. */
export type Source = {
  name: string;
  label: string;
  /** What the network shows about people who engage. */
  shows: { likers: boolean; reposters: boolean; replies: boolean };
  /** True when the comments are the signal even if the post itself is not (YouTube videos). */
  followEveryPost?: boolean;
  limits: SourceLimits;
  search(keyword: string, options: SearchOptions): Promise<FoundPost[]>;
  engagements?(post: { externalId: string; url: string }, options: { limit: number }): Promise<FoundEngagement[]>;
  /** Extra public profile details for one author (bio, linked site). */
  profile?(author: Author): Promise<Partial<Author>>;
};

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export type SourceDeps = {
  fetch: FetchLike;
  /** Sent on every request so a network can see who is calling and contact us. */
  userAgent: string;
  /** Pause between calls; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
};
