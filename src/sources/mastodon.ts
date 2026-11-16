import { firstUrl, normalizeKeyword, stripHtml } from "../text.ts";
import { asArray, asDate, asRecord, asText, requestJson } from "./http.ts";
import type { Author, FoundEngagement, FoundPost, Source, SourceDeps } from "./types.ts";

export type MastodonOptions = {
  /** Instances to read, by host name. Each instance has its own terms: read them before adding one. */
  instances: string[];
};

/** Mastodon has no open full-text search, only hashtag timelines. */
export function keywordToHashtag(keyword: string) {
  return normalizeKeyword(keyword).replace(/[^\p{L}\p{N}_]/gu, "");
}

function toAuthor(raw: unknown, instance: string): Author | undefined {
  const account = asRecord(raw);
  const acct = asText(account.acct);
  if (!acct || account.bot === true) return undefined;
  const bio = stripHtml(asText(account.note) ?? "");
  // People who ask not to be indexed, or tag their bio #nobot / #noindex, are left alone.
  if (account.noindex === true || /#no(bot|index|bots)\b/i.test(bio)) return undefined;
  const fieldLink = asArray(account.fields)
    .map((field) => firstUrl(stripHtml(asText(asRecord(field).value) ?? "")))
    .find(Boolean);
  return {
    handle: acct.includes("@") ? acct : `${acct}@${instance}`,
    name: asText(account.display_name),
    url: asText(account.url),
    bio: bio || undefined,
    website: fieldLink ?? firstUrl(bio),
  };
}

/**
 * Mastodon: public posts under a hashtag, plus who favourited, boosted or
 * replied.
 */
export function createMastodon(deps: SourceDeps, options: MastodonOptions): Source {
  const get = (instance: string, path: string) => requestJson(deps, `https://${instance}${path}`);

  return {
    name: "mastodon",
    label: "Mastodon",
    shows: { likers: true, reposters: true, replies: true },
    limits: { searchCost: options.instances.length },

    async search(keyword, { since, limit }) {
      const tag = keywordToHashtag(keyword);
      if (!tag) return [];
      const posts: FoundPost[] = [];
      for (const instance of options.instances) {
        const statuses = asArray(await get(instance, `/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=${Math.min(limit, 40)}`));
        for (const raw of statuses) {
          const status = asRecord(raw);
          const id = asText(status.id);
          const author = toAuthor(status.account, instance);
          const postedAt = asDate(status.created_at);
          const url = asText(status.url) ?? asText(status.uri);
          if (!id || !author || !postedAt || !url || status.visibility !== "public" || status.reblog) continue;
          posts.push({
            externalId: `${instance}/${id}`,
            kind: status.in_reply_to_id ? "comment" : "post",
            url,
            text: stripHtml(asText(status.content) ?? ""),
            author,
            postedAt,
            community: instance,
          });
        }
      }
      return posts
        .filter((post) => post.postedAt > since)
        .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())
        .slice(0, limit);
    },

    async engagements(post, { limit }) {
      const slash = post.externalId.indexOf("/");
      const instance = post.externalId.slice(0, slash);
      const id = post.externalId.slice(slash + 1);
      if (!options.instances.includes(instance) || !id) return [];
      const page = Math.min(limit, 80);
      const found: FoundEngagement[] = [];
      for (const raw of asArray(await get(instance, `/api/v1/statuses/${id}/favourited_by?limit=${page}`))) {
        const actor = toAuthor(raw, instance);
        if (actor) found.push({ kind: "like", actor });
      }
      for (const raw of asArray(await get(instance, `/api/v1/statuses/${id}/reblogged_by?limit=${page}`))) {
        const actor = toAuthor(raw, instance);
        if (actor) found.push({ kind: "repost", actor });
      }
      const context = asRecord(await get(instance, `/api/v1/statuses/${id}/context`));
      for (const raw of asArray(context.descendants)) {
        const reply = asRecord(raw);
        const replyId = asText(reply.id);
        const actor = toAuthor(reply.account, instance);
        const text = stripHtml(asText(reply.content) ?? "");
        if (!replyId || !actor || !text || reply.in_reply_to_id !== id || reply.visibility !== "public") continue;
        found.push({
          kind: "reply",
          actor,
          occurredAt: asDate(reply.created_at),
          externalId: `${instance}/${replyId}`,
          text,
          url: asText(reply.url),
        });
        if (found.length >= limit * 3) break;
      }
      return found;
    },
  };
}
