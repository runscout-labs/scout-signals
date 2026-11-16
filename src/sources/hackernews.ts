import { firstUrl, stripHtml } from "../text.ts";
import { asArray, asDate, asRecord, asText, query, requestJson } from "./http.ts";
import type { Author, FoundPost, Source, SourceDeps } from "./types.ts";

const SEARCH = "https://hn.algolia.com/api/v1/search_by_date";
const USER = "https://hacker-news.firebaseio.com/v0/user";

/**
 * Hacker News: keyword search through the public Algolia index (no key), and
 * the official Firebase API for a user's own "about" text. Upvoters are not
 * public, so there are no likers.
 */
export function createHackerNews(deps: SourceDeps): Source {
  return {
    name: "hackernews",
    label: "Hacker News",
    shows: { likers: false, reposters: false, replies: false },
    limits: { searchCost: 1 },

    async search(keyword, { since, limit }) {
      const url = `${SEARCH}?${query({
        query: `"${keyword}"`,
        tags: "(story,comment)",
        numericFilters: `created_at_i>${Math.floor(since.getTime() / 1000)}`,
        hitsPerPage: Math.min(limit, 100),
      })}`;
      const body = asRecord(await requestJson(deps, url));
      const posts: FoundPost[] = [];
      for (const raw of asArray(body.hits)) {
        const hit = asRecord(raw);
        const id = asText(hit.objectID);
        const author = asText(hit.author);
        const postedAt = asDate(hit.created_at_i) ?? asDate(hit.created_at);
        if (!id || !author || !postedAt) continue;
        const isComment = asArray(hit._tags).includes("comment") || typeof hit.comment_text === "string";
        const text = stripHtml(asText(isComment ? hit.comment_text : hit.story_text) ?? "");
        posts.push({
          externalId: id,
          kind: isComment ? "comment" : "post",
          url: `https://news.ycombinator.com/item?id=${id}`,
          title: asText(isComment ? hit.story_title : hit.title),
          text,
          author: { handle: author, url: `https://news.ycombinator.com/user?id=${encodeURIComponent(author)}` },
          postedAt,
          parentExternalId: isComment ? asText(hit.parent_id) ?? asText(hit.story_id) : undefined,
        });
      }
      return posts;
    },

    async profile(author: Author) {
      const user = asRecord(await requestJson(deps, `${USER}/${encodeURIComponent(author.handle)}.json`));
      const about = asText(user.about);
      if (!about) return {};
      const bio = stripHtml(about);
      return { bio, website: firstUrl(bio) };
    },
  };
}
