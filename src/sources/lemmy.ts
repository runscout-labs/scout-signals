import { firstUrl } from "../text.ts";
import { asArray, asDate, asRecord, asText, query, requestJson } from "./http.ts";
import type { Author, FoundPost, Source, SourceDeps } from "./types.ts";

export type LemmyOptions = {
  /** Instances to search, by host name: "lemmy.world". */
  instances: string[];
};

function toAuthor(raw: unknown): Author | undefined {
  const creator = asRecord(raw);
  const name = asText(creator.name);
  const actorId = asText(creator.actor_id);
  // Bots and deleted or banned accounts are not people showing intent.
  if (!name || !actorId || creator.bot_account === true || creator.deleted === true || creator.banned === true) return undefined;
  let host: string;
  try {
    host = new URL(actorId).host;
  } catch {
    return undefined;
  }
  const bio = asText(creator.bio);
  return { handle: `${name}@${host}`, name: asText(creator.display_name), url: actorId, bio, website: firstUrl(bio) };
}

/**
 * Lemmy (the federated Reddit-style forums): keyword search over posts and
 * comments on the chosen instances. Votes are not public by name.
 */
export function createLemmy(deps: SourceDeps, options: LemmyOptions): Source {
  async function searchType(instance: string, keyword: string, type: "Posts" | "Comments", limit: number) {
    const url = `https://${instance}/api/v3/search?${query({ q: keyword, type_: type, sort: "New", limit: Math.min(limit, 50) })}`;
    return asRecord(await requestJson(deps, url));
  }

  return {
    name: "lemmy",
    label: "Lemmy",
    shows: { likers: false, reposters: false, replies: false },
    limits: { searchCost: options.instances.length * 2 },

    async search(keyword, { since, limit }) {
      const posts: FoundPost[] = [];
      for (const instance of options.instances) {
        const postResults = await searchType(instance, keyword, "Posts", limit);
        for (const raw of asArray(postResults.posts)) {
          const view = asRecord(raw);
          const post = asRecord(view.post);
          const author = toAuthor(view.creator);
          const id = asText(post.ap_id);
          const postedAt = asDate(post.published);
          if (!author || !id || !postedAt || post.deleted === true || post.removed === true) continue;
          posts.push({
            externalId: id,
            kind: "post",
            url: id,
            title: asText(post.name),
            text: asText(post.body) ?? "",
            author,
            postedAt,
            community: asText(asRecord(view.community).name),
          });
        }
        const commentResults = await searchType(instance, keyword, "Comments", limit);
        for (const raw of asArray(commentResults.comments)) {
          const view = asRecord(raw);
          const comment = asRecord(view.comment);
          const author = toAuthor(view.creator);
          const id = asText(comment.ap_id);
          const postedAt = asDate(comment.published);
          const text = asText(comment.content);
          if (!author || !id || !postedAt || !text || comment.deleted === true || comment.removed === true) continue;
          posts.push({
            externalId: id,
            kind: "comment",
            url: id,
            title: asText(asRecord(view.post).name),
            text,
            author,
            postedAt,
            community: asText(asRecord(view.community).name),
            parentExternalId: asText(asRecord(view.post).ap_id),
          });
        }
      }
      // Lemmy has no "newer than" filter, and federation shows one post on many instances.
      const seen = new Set<string>();
      return posts
        .filter((post) => post.postedAt > since && !seen.has(post.externalId) && Boolean(seen.add(post.externalId)))
        .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())
        .slice(0, limit);
    },
  };
}
