import { decodeEntities, stripHtml } from "../text.ts";
import { SourceError, asArray, asDate, asRecord, asText, query, requestJson, sleep } from "./http.ts";
import type { Author, FoundPost, Source, SourceDeps } from "./types.ts";

const API = "https://api.stackexchange.com/2.3";

export type StackExchangeOptions = {
  /** Sites to search, by API name: "softwarerecs", "stackoverflow", "webapps"... */
  sites: string[];
  /** Optional free app key: raises the shared quota from 300 to 10,000 requests a day. */
  key?: string;
};

/**
 * Stack Exchange: new questions that mention a keyword, on the chosen sites.
 * Questions are the signal (someone asking); answers are not collected.
 */
export function createStackExchange(deps: SourceDeps, options: StackExchangeOptions): Source {
  const wait = deps.sleep ?? sleep;
  /** The API tells us to pause with a "backoff" field; ignoring it gets the IP banned. */
  let notBefore = 0;

  async function call(path: string, params: Record<string, string | number | undefined>) {
    const pause = notBefore - Date.now();
    if (pause > 0) await wait(Math.min(pause, 60_000));
    const body = asRecord(await requestJson(deps, `${API}${path}?${query({ ...params, key: options.key })}`));
    const backoff = Number(body.backoff);
    if (Number.isFinite(backoff) && backoff > 0) notBefore = Date.now() + backoff * 1000;
    if (body.error_id !== undefined) {
      throw new SourceError(`Stack Exchange error ${asText(body.error_id)}: ${asText(body.error_name) ?? "unknown"}`, 400);
    }
    return body;
  }

  const keyed = Boolean(options.key);
  return {
    name: "stackexchange",
    label: "Stack Exchange",
    shows: { likers: false, reposters: false, replies: false },
    limits: {
      searchCost: options.sites.length,
      // The quota is shared by searches and profile reads: 300 a day without a key, 10,000 with one.
      searchesPerDay: keyed ? 8000 : 230,
      readsPerDay: keyed ? 1500 : 50,
      minSearchIntervalMinutes: 360,
    },

    async search(keyword, { since, limit }) {
      const posts: FoundPost[] = [];
      for (const site of options.sites) {
        const body = await call("/search/advanced", {
          q: `"${keyword}"`,
          site,
          sort: "creation",
          order: "desc",
          fromdate: Math.floor(since.getTime() / 1000) + 1,
          pagesize: Math.min(limit, 100),
          filter: "withbody",
        });
        for (const raw of asArray(body.items)) {
          const item = asRecord(raw);
          const owner = asRecord(item.owner);
          const id = asText(item.question_id);
          const userId = asText(owner.user_id);
          const postedAt = asDate(item.creation_date);
          const link = asText(item.link);
          // Deleted accounts have no user id; there is nobody to attribute the post to.
          if (!id || !userId || !postedAt || !link || owner.user_type === "does_not_exist") continue;
          posts.push({
            externalId: `${site}/${id}`,
            kind: "post",
            url: link,
            title: decodeEntities(asText(item.title) ?? ""),
            text: stripHtml(asText(item.body) ?? ""),
            author: {
              handle: `${userId}@${site}`,
              name: decodeEntities(asText(owner.display_name) ?? ""),
              url: asText(owner.link),
            },
            postedAt,
            community: site,
          });
        }
      }
      return posts.sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime()).slice(0, limit);
    },

    async profile(author: Author) {
      const [userId, site] = author.handle.split("@");
      if (!userId || !site) return {};
      const body = await call(`/users/${encodeURIComponent(userId)}`, { site });
      const user = asRecord(asArray(body.items)[0]);
      return { bio: asText(user.location), website: asText(user.website_url) };
    },
  };
}
