import { decodeEntities } from "../text.ts";
import { SourceError, asArray, asDate, asRecord, asText, query, requestJson } from "./http.ts";
import type { FoundEngagement, FoundPost, Source, SourceDeps } from "./types.ts";

const API = "https://www.googleapis.com/youtube/v3";

export type YouTubeOptions = {
  /** A free API key from Google Cloud (YouTube Data API v3). */
  apiKey: string;
};

/**
 * YouTube: finds new videos about a keyword, then reads the comments under
 * them. The commenters are the signal (people comparing tools under a review).
 * Likes are only a count on YouTube, so there are no likers.
 *
 * YouTube's rules: 100 searches a day on the free quota, and stored data must
 * be refreshed or deleted within 30 days, which is why this source has a hard
 * 30-day retention.
 */
export function createYouTube(deps: SourceDeps, options: YouTubeOptions): Source {
  return {
    name: "youtube",
    label: "YouTube",
    shows: { likers: false, reposters: false, replies: true },
    followEveryPost: true,
    limits: {
      searchCost: 1,
      searchesPerDay: 90,
      readsPerDay: 5000,
      minSearchIntervalMinutes: 24 * 60,
      hardRetentionDays: 30,
    },

    async search(keyword, { since, limit }) {
      const url = `${API}/search?${query({
        part: "snippet",
        type: "video",
        order: "date",
        q: `"${keyword}"`,
        publishedAfter: since.toISOString(),
        maxResults: Math.min(limit, 25),
        key: options.apiKey,
      })}`;
      const body = asRecord(await requestJson(deps, url));
      const posts: FoundPost[] = [];
      for (const raw of asArray(body.items)) {
        const item = asRecord(raw);
        const snippet = asRecord(item.snippet);
        const videoId = asText(asRecord(item.id).videoId);
        const channelId = asText(snippet.channelId);
        const postedAt = asDate(snippet.publishedAt);
        if (!videoId || !channelId || !postedAt) continue;
        posts.push({
          externalId: videoId,
          kind: "post",
          url: `https://www.youtube.com/watch?v=${videoId}`,
          title: decodeEntities(asText(snippet.title) ?? ""),
          text: decodeEntities(asText(snippet.description) ?? ""),
          author: {
            handle: channelId,
            name: decodeEntities(asText(snippet.channelTitle) ?? ""),
            url: `https://www.youtube.com/channel/${channelId}`,
          },
          postedAt,
        });
      }
      return posts;
    },

    async engagements(post, { limit }) {
      const url = `${API}/commentThreads?${query({
        part: "snippet",
        videoId: post.externalId,
        order: "time",
        textFormat: "plainText",
        maxResults: Math.min(limit, 100),
        key: options.apiKey,
      })}`;
      let body: Record<string, unknown>;
      try {
        body = asRecord(await requestJson(deps, url));
      } catch (error) {
        // Comments turned off, or the video was removed: nothing to read.
        if (error instanceof SourceError && (error.status === 403 || error.status === 404)) return [];
        throw error;
      }
      const found: FoundEngagement[] = [];
      for (const raw of asArray(body.items)) {
        const top = asRecord(asRecord(asRecord(raw).snippet).topLevelComment);
        const snippet = asRecord(top.snippet);
        const commentId = asText(top.id);
        const channelId = asText(asRecord(snippet.authorChannelId).value);
        const text = asText(snippet.textDisplay) ?? asText(snippet.textOriginal);
        if (!commentId || !channelId || !text) continue;
        found.push({
          kind: "reply",
          actor: {
            handle: channelId,
            name: asText(snippet.authorDisplayName),
            url: asText(snippet.authorChannelUrl) ?? `https://www.youtube.com/channel/${channelId}`,
          },
          occurredAt: asDate(snippet.publishedAt),
          externalId: commentId,
          text,
          url: `${post.url}&lc=${commentId}`,
        });
      }
      return found;
    },
  };
}
