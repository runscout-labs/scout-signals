import { firstUrl } from "../text.ts";
import { SourceError, asArray, asDate, asRecord, asText, query, requestJson } from "./http.ts";
import type { Author, FoundEngagement, FoundPost, Source, SourceDeps } from "./types.ts";

/** Reads that need no login. The first is cached and preferred by Bluesky. */
const PUBLIC_HOSTS = ["https://public.api.bsky.app", "https://api.bsky.app"];
/** Search without login works on this host more often than on the cached one. */
const SEARCH_HOSTS = ["https://api.bsky.app", "https://public.api.bsky.app"];

export type BlueskyOptions = {
  /** Optional login. With it, search goes through the account's own server and is dependable. */
  handle?: string;
  appPassword?: string;
  /** The account's server (PDS). */
  service?: string;
};

function toAuthor(raw: unknown): Author | undefined {
  const actor = asRecord(raw);
  const handle = asText(actor.handle);
  if (!handle || handle === "handle.invalid") return undefined;
  const bio = asText(actor.description);
  // A handle on the person's own domain is a site they chose to show.
  const ownDomain = !/\.bsky\.social$/i.test(handle) ? `https://${handle}` : undefined;
  return {
    handle,
    name: asText(actor.displayName),
    url: `https://bsky.app/profile/${handle}`,
    bio,
    website: firstUrl(bio) ?? ownDomain,
  };
}

function postUrl(handle: string, uri: string) {
  return `https://bsky.app/profile/${handle}/post/${uri.split("/").pop()}`;
}

/**
 * Bluesky: keyword search, plus the people who liked, reposted or replied to a
 * post. All of that is public on the network.
 */
export function createBluesky(deps: SourceDeps, options: BlueskyOptions = {}): Source {
  const service = (options.service ?? "https://bsky.social").replace(/\/+$/, "");
  const canLogin = Boolean(options.handle && options.appPassword);
  let token: string | undefined;

  async function login() {
    const session = asRecord(
      await requestJson(deps, `${service}/xrpc/com.atproto.server.createSession`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identifier: options.handle, password: options.appPassword }),
      }),
    );
    token = asText(session.accessJwt);
    if (!token) throw new SourceError("Bluesky login returned no session");
    return token;
  }

  /** Try each host in turn; a 403 from one often means "use the other". */
  async function publicGet(hosts: string[], path: string) {
    let last: unknown;
    for (const host of hosts) {
      try {
        return asRecord(await requestJson(deps, `${host}${path}`));
      } catch (error) {
        last = error;
        if (!(error instanceof SourceError) || (error.status !== 403 && error.status !== undefined && error.status < 500)) throw error;
      }
    }
    throw last;
  }

  async function searchRequest(path: string) {
    if (!canLogin) return publicGet(SEARCH_HOSTS, path);
    for (let attempt = 0; ; attempt++) {
      const bearer = token ?? (await login());
      try {
        return asRecord(await requestJson(deps, `${service}${path}`, { headers: { authorization: `Bearer ${bearer}` } }));
      } catch (error) {
        // An expired session answers 400 or 401; log in again once.
        const expired = error instanceof SourceError && (error.status === 401 || error.status === 400);
        if (!expired || attempt > 0) throw error;
        token = undefined;
      }
    }
  }

  return {
    name: "bluesky",
    label: "Bluesky",
    shows: { likers: true, reposters: true, replies: true },
    limits: { searchCost: 1 },

    async search(keyword, { since, limit }) {
      const path = `/xrpc/app.bsky.feed.searchPosts?${query({
        q: `"${keyword}"`,
        sort: "latest",
        since: since.toISOString(),
        limit: Math.min(limit, 100),
      })}`;
      const body = await searchRequest(path);
      const posts: FoundPost[] = [];
      for (const raw of asArray(body.posts)) {
        const post = asRecord(raw);
        const record = asRecord(post.record);
        const uri = asText(post.uri);
        const author = toAuthor(post.author);
        const postedAt = asDate(record.createdAt) ?? asDate(post.indexedAt);
        const text = asText(record.text);
        if (!uri || !author || !postedAt || !text) continue;
        const parent = asText(asRecord(asRecord(record.reply).parent).uri);
        posts.push({
          externalId: uri,
          kind: parent ? "comment" : "post",
          url: postUrl(author.handle, uri),
          text,
          author,
          postedAt,
          parentExternalId: parent,
        });
      }
      return posts;
    },

    async engagements(post, { limit }) {
      const uri = encodeURIComponent(post.externalId);
      const page = Math.min(limit, 100);
      const found: FoundEngagement[] = [];

      const likes = await publicGet(PUBLIC_HOSTS, `/xrpc/app.bsky.feed.getLikes?uri=${uri}&limit=${page}`);
      for (const raw of asArray(likes.likes)) {
        const like = asRecord(raw);
        const actor = toAuthor(like.actor);
        if (actor) found.push({ kind: "like", actor, occurredAt: asDate(like.createdAt) });
      }

      const reposts = await publicGet(PUBLIC_HOSTS, `/xrpc/app.bsky.feed.getRepostedBy?uri=${uri}&limit=${page}`);
      for (const raw of asArray(reposts.repostedBy)) {
        const actor = toAuthor(raw);
        if (actor) found.push({ kind: "repost", actor });
      }

      const thread = await publicGet(PUBLIC_HOSTS, `/xrpc/app.bsky.feed.getPostThread?uri=${uri}&depth=1&parentHeight=0`);
      for (const raw of asArray(asRecord(thread.thread).replies).slice(0, page)) {
        const reply = asRecord(asRecord(raw).post);
        const record = asRecord(reply.record);
        const replyUri = asText(reply.uri);
        const actor = toAuthor(reply.author);
        const text = asText(record.text);
        if (!replyUri || !actor || !text) continue;
        found.push({
          kind: "reply",
          actor,
          occurredAt: asDate(record.createdAt),
          externalId: replyUri,
          text,
          url: postUrl(actor.handle, replyUri),
        });
      }
      return found;
    },

    async profile(author: Author) {
      const body = await publicGet(PUBLIC_HOSTS, `/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(author.handle)}`);
      const profile = toAuthor(body);
      return profile ? { name: profile.name, bio: profile.bio, website: profile.website } : {};
    },
  };
}
