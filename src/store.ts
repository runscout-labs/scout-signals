import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Intent } from "./intent.ts";
import { ownDomain } from "./text.ts";

/** The little the store needs from Postgres, so tests can run on an in-process database. */
export type Db = {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
  /** Runs several statements with no parameters (the schema file). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
};

export type Watch = {
  id: string;
  workspaceId: string;
  campaignId: string;
  keywords: string[];
  excludeKeywords: string[];
  sources: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type Cursor = {
  source: string;
  keyword: string;
  lastSeenAt: Date | null;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  failCount: number;
  lastError: string | null;
};

export type PostRow = {
  id: string;
  source: string;
  externalId: string;
  kind: "post" | "comment";
  url: string;
  title: string | null;
  body: string;
  community: string | null;
  parentExternalId: string | null;
  authorHandle: string;
  authorName: string | null;
  authorUrl: string | null;
  authorBio: string | null;
  authorWebsite: string | null;
  authorCompany: string | null;
  judgedBy: "rules" | "ai";
  intent: Intent;
  score: number;
  reason: string;
  postedAt: Date;
  followUntil: Date | null;
};

export type EngagementRow = {
  id: string;
  postId: string;
  kind: "like" | "repost" | "reply";
  actorHandle: string;
  actorName: string | null;
  actorUrl: string | null;
  actorBio: string | null;
  actorWebsite: string | null;
  actorCompany: string | null;
  judgedBy: "rules" | "ai";
  body: string | null;
  url: string | null;
  intent: Intent | "engaged";
  score: number;
  reason: string;
  occurredAt: Date | null;
};

export type SignalInput = {
  watchId: string;
  postId: string;
  engagementId: string | null;
  keyword: string;
  kind: "post" | "comment" | "like" | "repost" | "reply";
  intent: string;
  score: number;
  reason: string;
};

export const SIGNAL_STATUSES = ["new", "lead_created", "contacted", "replied", "dismissed"] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];
/** Signals in these states are history worth keeping past the normal retention. */
const KEPT_STATUSES = ["lead_created", "contacted", "replied"];

export const postId = (source: string, externalId: string) => `${source}:${externalId}`;
export const watchId = (workspaceId: string, campaignId: string) => createHash("sha256").update(`${workspaceId}\n${campaignId}`).digest("hex").slice(0, 32);
export const signalId = (watch: string, post: string, engagement: string | null) =>
  createHash("sha256").update(`${watch}\n${post}\n${engagement ?? ""}`).digest("hex").slice(0, 32);

const iso = (value: unknown) => new Date(value as string | Date).toISOString();
const dateOrNull = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string | Date));

function toWatch(row: Record<string, unknown>): Watch {
  return {
    id: row.id as string,
    workspaceId: row.workspace_id as string,
    campaignId: row.campaign_id as string,
    keywords: row.keywords as string[],
    excludeKeywords: row.exclude_keywords as string[],
    sources: row.sources as string[],
    enabled: row.enabled as boolean,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export type SignalFilter = {
  workspaceId: string;
  campaignId?: string;
  status?: SignalStatus;
  source?: string;
  minScore?: number;
  since?: Date;
  /** Opaque cursor from the previous page. */
  before?: string;
  /** Leave out signals the user dismissed. */
  hideDismissed?: boolean;
  /** Only this signal. */
  id?: string;
  limit: number;
};

export function createStore(db: Db, schema: string) {
  const t = (name: string) => `${schema}.${name}`;

  return {
    async migrate() {
      const sql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").replaceAll("__SCHEMA__", schema);
      await db.exec(sql);
    },

    async ping() {
      await db.query("select 1");
    },

    // ---- watches ----

    async upsertWatch(input: Omit<Watch, "id" | "createdAt" | "updatedAt">, now: Date) {
      const { rows } = await db.query(
        `insert into ${t("watches")} (id, workspace_id, campaign_id, keywords, exclude_keywords, sources, enabled, created_at, updated_at)
         values ($1, $2, $3, $4::text[], $5::text[], $6::text[], $7, $8::timestamptz, $8::timestamptz)
         on conflict (workspace_id, campaign_id) do update
           set keywords = excluded.keywords, exclude_keywords = excluded.exclude_keywords,
               sources = excluded.sources, enabled = excluded.enabled, updated_at = excluded.updated_at
         returning *`,
        [watchId(input.workspaceId, input.campaignId), input.workspaceId, input.campaignId, input.keywords, input.excludeKeywords, input.sources, input.enabled, now.toISOString()],
      );
      return toWatch(rows[0]!);
    },

    async listWatches(filter: { workspaceId?: string; enabledOnly?: boolean } = {}) {
      const { rows } = await db.query(
        `select * from ${t("watches")}
         where ($1::text is null or workspace_id = $1) and ($2::boolean is not true or enabled)
         order by created_at, id`,
        [filter.workspaceId ?? null, filter.enabledOnly ?? false],
      );
      return rows.map(toWatch);
    },

    async deleteWatch(workspaceId: string, campaignId: string) {
      const { rows } = await db.query(`delete from ${t("watches")} where workspace_id = $1 and campaign_id = $2 returning id`, [workspaceId, campaignId]);
      return rows.length > 0;
    },

    // ---- cursors ----

    async cursors() {
      const { rows } = await db.query(`select * from ${t("cursors")}`);
      const map = new Map<string, Cursor>();
      for (const row of rows) {
        map.set(`${row.source as string}\n${row.keyword as string}`, {
          source: row.source as string,
          keyword: row.keyword as string,
          lastSeenAt: dateOrNull(row.last_seen_at),
          lastRunAt: dateOrNull(row.last_run_at),
          nextRunAt: dateOrNull(row.next_run_at),
          failCount: Number(row.fail_count),
          lastError: (row.last_error as string | null) ?? null,
        });
      }
      return map;
    },

    async cursorSucceeded(source: string, keyword: string, lastSeenAt: Date, now: Date, nextRunAt: Date) {
      await db.query(
        `insert into ${t("cursors")} (source, keyword, last_seen_at, last_run_at, next_run_at, fail_count, last_error)
         values ($1, $2, $3::timestamptz, $4::timestamptz, $5::timestamptz, 0, null)
         on conflict (source, keyword) do update
           set last_seen_at = excluded.last_seen_at, last_run_at = excluded.last_run_at,
               next_run_at = excluded.next_run_at, fail_count = 0, last_error = null`,
        [source, keyword, lastSeenAt.toISOString(), now.toISOString(), nextRunAt.toISOString()],
      );
    },

    /** Keeps last_seen_at, so the retry picks up where the last good run stopped. */
    async cursorFailed(source: string, keyword: string, error: string, now: Date, nextRunAt: Date) {
      await db.query(
        `insert into ${t("cursors")} (source, keyword, last_run_at, next_run_at, fail_count, last_error)
         values ($1, $2, $3::timestamptz, $4::timestamptz, 1, $5)
         on conflict (source, keyword) do update
           set last_run_at = excluded.last_run_at, next_run_at = excluded.next_run_at,
               fail_count = ${t("cursors")}.fail_count + 1, last_error = excluded.last_error`,
        [source, keyword, now.toISOString(), nextRunAt.toISOString(), error.slice(0, 500)],
      );
    },

    // ---- posts ----

    async existingPosts(ids: string[]) {
      if (!ids.length) return new Map<string, { intent: Intent; score: number; reason: string; kind: "post" | "comment" }>();
      const { rows } = await db.query(`select id, intent, score, reason, kind from ${t("posts")} where id = any($1::text[])`, [ids]);
      return new Map(rows.map((row) => [row.id as string, { intent: row.intent as Intent, score: Number(row.score), reason: row.reason as string, kind: row.kind as "post" | "comment" }]));
    },

    async insertPost(post: PostRow, now: Date) {
      const { rows } = await db.query(
        `insert into ${t("posts")} (id, source, external_id, kind, url, title, body, community, parent_external_id,
           author_handle, author_name, author_url, author_bio, author_website, intent, score, reason, posted_at, fetched_at, follow_until, author_company, judged_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::timestamptz,$19::timestamptz,$20::timestamptz,$21,$22)
         on conflict (id) do nothing returning id`,
        [
          post.id, post.source, post.externalId, post.kind, post.url, post.title, post.body, post.community, post.parentExternalId,
          post.authorHandle, post.authorName, post.authorUrl, post.authorBio, post.authorWebsite, post.intent, post.score, post.reason,
          post.postedAt.toISOString(), now.toISOString(), post.followUntil ? post.followUntil.toISOString() : null, post.authorCompany, post.judgedBy,
        ],
      );
      return rows.length > 0;
    },

    async addPostKeyword(id: string, keyword: string) {
      await db.query(`insert into ${t("post_keywords")} (post_id, keyword) values ($1, $2) on conflict do nothing`, [id, keyword]);
    },

    async postKeywords(id: string) {
      const { rows } = await db.query(`select keyword from ${t("post_keywords")} where post_id = $1`, [id]);
      return rows.map((row) => row.keyword as string);
    },

    /** Stored posts for some keywords: used to fill a new watch from what is already known. */
    async postsForKeywords(keywords: string[], since: Date, limit: number) {
      if (!keywords.length) return [];
      const { rows } = await db.query(
        `select p.id, p.source, p.kind, p.title, p.body, p.intent, p.score, p.reason, k.keyword
         from ${t("posts")} p join ${t("post_keywords")} k on k.post_id = p.id
         where k.keyword = any($1::text[]) and p.posted_at > $2::timestamptz
         order by p.posted_at desc limit $3`,
        [keywords, since.toISOString(), limit],
      );
      return rows.map((row) => ({
        id: row.id as string,
        source: row.source as string,
        kind: row.kind as "post" | "comment",
        title: (row.title as string | null) ?? "",
        body: row.body as string,
        intent: row.intent as Intent,
        score: Number(row.score),
        reason: row.reason as string,
        keyword: row.keyword as string,
      }));
    },

    /** Posts whose likes and replies are due a look, least recently checked first. */
    async postsToFollow(now: Date, sources: string[], checkedBefore: Date, limit: number) {
      if (!sources.length || limit <= 0) return [];
      const { rows } = await db.query(
        `select id, source, external_id, url, title, body, author_handle, intent, score, reason from ${t("posts")}
         where source = any($1::text[]) and follow_until > $2::timestamptz
           and (engagements_checked_at is null or engagements_checked_at < $3::timestamptz)
         order by engagements_checked_at asc nulls first, posted_at desc limit $4`,
        [sources, now.toISOString(), checkedBefore.toISOString(), limit],
      );
      return rows.map((row) => ({
        id: row.id as string,
        source: row.source as string,
        externalId: row.external_id as string,
        url: row.url as string,
        title: (row.title as string | null) ?? "",
        body: row.body as string,
        authorHandle: row.author_handle as string,
        intent: row.intent as Intent,
        score: Number(row.score),
        reason: row.reason as string,
      }));
    },

    async markEngagementsChecked(id: string, now: Date) {
      await db.query(`update ${t("posts")} set engagements_checked_at = $2::timestamptz where id = $1`, [id, now.toISOString()]);
    },

    // ---- engagements and signals ----

    async insertEngagement(engagement: EngagementRow, now: Date) {
      const { rows } = await db.query(
        `insert into ${t("engagements")} (id, post_id, kind, actor_handle, actor_name, actor_url, actor_bio, actor_website, body, url, intent, score, reason, occurred_at, fetched_at, actor_company, judged_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz,$15::timestamptz,$16,$17)
         on conflict (id) do nothing returning id`,
        [
          engagement.id, engagement.postId, engagement.kind, engagement.actorHandle, engagement.actorName, engagement.actorUrl,
          engagement.actorBio, engagement.actorWebsite, engagement.body, engagement.url, engagement.intent, engagement.score,
          engagement.reason, engagement.occurredAt ? engagement.occurredAt.toISOString() : null, now.toISOString(), engagement.actorCompany, engagement.judgedBy,
        ],
      );
      return rows.length > 0;
    },

    async insertSignal(signal: SignalInput, now: Date) {
      const { rows } = await db.query(
        `insert into ${t("signals")} (id, watch_id, post_id, engagement_id, keyword, kind, intent, score, reason, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$10::timestamptz)
         on conflict (id) do nothing returning id`,
        [
          signalId(signal.watchId, signal.postId, signal.engagementId), signal.watchId, signal.postId, signal.engagementId,
          signal.keyword, signal.kind, signal.intent, signal.score, signal.reason, now.toISOString(),
        ],
      );
      return rows.length > 0;
    },

    async listSignals(filter: SignalFilter) {
      const [beforeAt, beforeId] = filter.before ? filter.before.split("|") : [null, null];
      const { rows } = await db.query(
        `select s.id, s.keyword, s.kind, s.intent, s.score, s.reason, s.status, s.created_at,
                w.workspace_id, w.campaign_id,
                p.source, p.kind as post_kind, p.url as post_url, p.title, p.body as post_body, p.community, p.posted_at,
                p.author_handle, p.author_name, p.author_url, p.author_bio, p.author_website,
                e.actor_handle, e.actor_name, e.actor_url, e.actor_bio, e.actor_website, e.body as engagement_body,
                e.url as engagement_url, e.occurred_at,
                p.author_company, e.actor_company, p.judged_by as post_judged_by, e.judged_by as engagement_judged_by
         from ${t("signals")} s
         join ${t("watches")} w on w.id = s.watch_id
         join ${t("posts")} p on p.id = s.post_id
         left join ${t("engagements")} e on e.id = s.engagement_id
         where w.workspace_id = $1
           and ($2::text is null or w.campaign_id = $2)
           and ($3::text is null or s.status = $3)
           and ($4::text is null or p.source = $4)
           and s.score >= $5
           and ($6::timestamptz is null or s.created_at > $6::timestamptz)
           and ($7::timestamptz is null or (s.created_at, s.id) < ($7::timestamptz, $8::text))
           and ($10::boolean is not true or s.status <> 'dismissed')
           and ($11::text is null or s.id = $11)
         order by s.created_at desc, s.id desc
         limit $9`,
        [
          filter.workspaceId, filter.campaignId ?? null, filter.status ?? null, filter.source ?? null, filter.minScore ?? 0,
          filter.since ? filter.since.toISOString() : null, beforeAt, beforeId ?? "", filter.limit + 1,
          filter.hideDismissed ?? false, filter.id ?? null,
        ],
      );
      const page = rows.slice(0, filter.limit);
      const signals = page.map((row) => {
        const engaged = row.actor_handle !== null && row.actor_handle !== undefined;
        const website = ((engaged ? row.actor_website : row.author_website) as string | null) ?? null;
        return {
          id: row.id as string,
          workspaceId: row.workspace_id as string,
          campaignId: row.campaign_id as string,
          source: row.source as string,
          keyword: row.keyword as string,
          /** What the person did: wrote the post or comment, or liked / reposted / replied to it. */
          kind: row.kind as string,
          intent: row.intent as string,
          score: Number(row.score),
          reason: row.reason as string,
          status: row.status as SignalStatus,
          createdAt: iso(row.created_at),
          occurredAt: iso(engaged && row.occurred_at ? row.occurred_at : row.posted_at),
          /** The person who showed intent. */
          person: {
            handle: (engaged ? row.actor_handle : row.author_handle) as string,
            name: ((engaged ? row.actor_name : row.author_name) as string | null) ?? null,
            url: ((engaged ? row.actor_url : row.author_url) as string | null) ?? null,
            bio: ((engaged ? row.actor_bio : row.author_bio) as string | null) ?? null,
            website,
            /** A company the person named in their own words, when the AI check found one. */
            company: ((engaged ? row.actor_company : row.author_company) as string | null) ?? null,
            /** The domain of the site they linked themselves, when it is not a social network. */
            companyDomain: ownDomain(website) ?? null,
          },
          /** Whether the rules alone or the AI check decided this was intent. */
          judgedBy: ((engaged ? row.engagement_judged_by : row.post_judged_by) as string | null) ?? "rules",
          /** What they wrote, when they wrote something. */
          text: ((engaged ? row.engagement_body : row.post_body) as string | null) ?? null,
          url: ((engaged ? row.engagement_url : null) as string | null) ?? (row.post_url as string),
          post: {
            kind: row.post_kind as string,
            url: row.post_url as string,
            title: (row.title as string | null) ?? null,
            text: row.post_body as string,
            community: (row.community as string | null) ?? null,
            postedAt: iso(row.posted_at),
            author: { handle: row.author_handle as string, name: (row.author_name as string | null) ?? null, url: (row.author_url as string | null) ?? null },
          },
        };
      });
      const last = page[page.length - 1];
      return { signals, next: rows.length > filter.limit && last ? `${iso(last.created_at)}|${last.id as string}` : null };
    },

    async getSignal(workspaceId: string, id: string) {
      return (await this.listSignals({ workspaceId, id, limit: 1 })).signals[0] ?? null;
    },

    /**
     * Dismissing a signal also mutes that person for that campaign, so they do
     * not come back with their next post. Any other status lifts the mute.
     */
    async updateSignalStatus(id: string, workspaceId: string, status: SignalStatus, now: Date) {
      const { rows } = await db.query(
        `update ${t("signals")} s set status = $3, updated_at = $4::timestamptz
         from ${t("watches")} w where w.id = s.watch_id and s.id = $1 and w.workspace_id = $2 returning s.id`,
        [id, workspaceId, status, now.toISOString()],
      );
      if (!rows.length) return false;
      const person = `select s.watch_id, p.source, lower(coalesce(e.actor_handle, p.author_handle)) as handle
         from ${t("signals")} s join ${t("posts")} p on p.id = s.post_id
         left join ${t("engagements")} e on e.id = s.engagement_id where s.id = $1`;
      if (status === "dismissed") {
        await db.query(`insert into ${t("mutes")} (watch_id, source, handle, created_at) select m.watch_id, m.source, m.handle, $2::timestamptz from (${person}) m on conflict do nothing`, [id, now.toISOString()]);
      } else {
        await db.query(`delete from ${t("mutes")} d using (${person}) m where d.watch_id = m.watch_id and d.source = m.source and d.handle = m.handle`, [id]);
      }
      return true;
    },

    /** What a workspace got out of social signals lately: per day, per network, per status. */
    async usage(workspaceId: string, since: Date) {
      const base = `from ${t("signals")} s join ${t("watches")} w on w.id = s.watch_id join ${t("posts")} p on p.id = s.post_id
         where w.workspace_id = $1 and s.created_at > $2::timestamptz`;
      const params = [workspaceId, since.toISOString()];
      const [days, sources, statuses, watches] = await Promise.all([
        db.query(`select to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*) as count ${base} group by 1 order by 1`, params),
        db.query(`select p.source, count(*) as count ${base} group by 1 order by 1`, params),
        db.query(`select s.status, count(*) as count ${base} group by 1 order by 1`, params),
        db.query(`select count(*) as watches, coalesce(sum(cardinality(keywords)), 0) as keywords from ${t("watches")} where workspace_id = $1 and enabled`, [workspaceId]),
      ]);
      const pairs = (rows: Record<string, unknown>[], key: string) => Object.fromEntries(rows.map((row) => [row[key] as string, Number(row.count)]));
      return {
        since: since.toISOString(),
        signalsByDay: pairs(days.rows, "day"),
        signalsBySource: pairs(sources.rows, "source"),
        signalsByStatus: pairs(statuses.rows, "status"),
        activeWatches: Number(watches.rows[0]?.watches ?? 0),
        activeKeywords: Number(watches.rows[0]?.keywords ?? 0),
      };
    },

    /** Keys are "watchId\nsource\nhandle" in lower case. */
    async mutes() {
      const { rows } = await db.query(`select watch_id, source, handle from ${t("mutes")}`);
      return new Set(rows.map((row) => `${row.watch_id as string}\n${row.source as string}\n${row.handle as string}`));
    },

    // ---- opt-outs ----

    /** Keys are "source\nhandle" in lower case; source "*" means every network. */
    async optOuts() {
      const { rows } = await db.query(`select source, handle from ${t("opt_outs")}`);
      return new Set(rows.map((row) => `${row.source as string}\n${row.handle as string}`));
    },

    /** Records the opt-out and removes everything already stored about that person. */
    async addOptOut(source: string, handle: string, now: Date) {
      const lower = handle.trim().toLowerCase();
      await db.query(`insert into ${t("opt_outs")} (source, handle, created_at) values ($1, $2, $3::timestamptz) on conflict do nothing`, [source, lower, now.toISOString()]);
      const engagements = await db.query(
        `delete from ${t("engagements")} e using ${t("posts")} p
         where p.id = e.post_id and lower(e.actor_handle) = $2 and ($1 = '*' or p.source = $1) returning e.id`,
        [source, lower],
      );
      const posts = await db.query(`delete from ${t("posts")} where lower(author_handle) = $2 and ($1 = '*' or source = $1) returning id`, [source, lower]);
      return { deletedPosts: posts.rows.length, deletedEngagements: engagements.rows.length };
    },

    // ---- quotas, lease, retention, runs ----

    /** Takes `cost` requests from a daily budget. False when the budget would be exceeded. */
    async takeBudget(bucket: string, now: Date, cost: number, perDay: number) {
      if (cost > perDay) return false;
      const { rows } = await db.query(
        `insert into ${t("usage")} as u (bucket, day, requests) values ($1, $2::date, $3)
         on conflict (bucket, day) do update set requests = u.requests + $3 where u.requests + $3 <= $4
         returning requests`,
        [bucket, now.toISOString().slice(0, 10), cost, perDay],
      );
      return rows.length > 0;
    },

    async acquireLease(name: string, holder: string, now: Date, ttlSeconds: number) {
      const { rows } = await db.query(
        `insert into ${t("leases")} as l (name, holder, expires_at) values ($1, $2, $4::timestamptz)
         on conflict (name) do update set holder = $2, expires_at = $4::timestamptz
           where l.expires_at < $3::timestamptz or l.holder = $2
         returning holder`,
        [name, holder, now.toISOString(), new Date(now.getTime() + ttlSeconds * 1000).toISOString()],
      );
      return rows.length > 0;
    },

    async releaseLease(name: string, holder: string) {
      await db.query(`delete from ${t("leases")} where name = $1 and holder = $2`, [name, holder]);
    },

    async deleteOldData(now: Date, retentionDays: number, hard: { source: string; days: number }[]) {
      let posts = 0;
      const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
      const normal = await db.query(
        `delete from ${t("posts")} p where p.posted_at < $1::timestamptz
           and not exists (select 1 from ${t("signals")} s where s.post_id = p.id and s.status = any($2::text[]))
         returning p.id`,
        [cutoff, KEPT_STATUSES],
      );
      posts += normal.rows.length;
      for (const rule of hard) {
        const hardCutoff = new Date(now.getTime() - rule.days * 86_400_000).toISOString();
        await db.query(
          `delete from ${t("engagements")} e using ${t("posts")} p where p.id = e.post_id and p.source = $1 and e.fetched_at < $2::timestamptz`,
          [rule.source, hardCutoff],
        );
        const removed = await db.query(`delete from ${t("posts")} where source = $1 and fetched_at < $2::timestamptz returning id`, [rule.source, hardCutoff]);
        posts += removed.rows.length;
      }
      const monthAgo = new Date(now.getTime() - 30 * 86_400_000).toISOString();
      await db.query(`delete from ${t("runs")} where finished_at < $1::timestamptz`, [monthAgo]);
      await db.query(`delete from ${t("usage")} where day < $1::date`, [monthAgo.slice(0, 10)]);
      return posts;
    },

    async recordRun(id: string, startedAt: Date, finishedAt: Date, stats: unknown) {
      await db.query(`insert into ${t("runs")} (id, started_at, finished_at, stats) values ($1, $2::timestamptz, $3::timestamptz, $4::jsonb)`, [
        id, startedAt.toISOString(), finishedAt.toISOString(), JSON.stringify(stats),
      ]);
    },

    async stats(now: Date) {
      const usage = await db.query(`select bucket, requests from ${t("usage")} where day = $1::date order by bucket`, [now.toISOString().slice(0, 10)]);
      const lastRun = await db.query(`select started_at, finished_at, stats from ${t("runs")} order by finished_at desc limit 1`);
      const posts = await db.query(`select source, count(*) as count from ${t("posts")} group by source order by source`);
      const signals = await db.query(
        `select p.source, count(*) as count from ${t("signals")} s join ${t("posts")} p on p.id = s.post_id group by p.source order by p.source`,
      );
      const failing = await db.query(`select source, keyword, fail_count, last_error, next_run_at from ${t("cursors")} where fail_count > 0 order by source, keyword`);
      const run = lastRun.rows[0];
      return {
        requestsToday: Object.fromEntries(usage.rows.map((row) => [row.bucket as string, Number(row.requests)])),
        postsBySource: Object.fromEntries(posts.rows.map((row) => [row.source as string, Number(row.count)])),
        signalsBySource: Object.fromEntries(signals.rows.map((row) => [row.source as string, Number(row.count)])),
        failingSearches: failing.rows.map((row) => ({
          source: row.source as string,
          keyword: row.keyword as string,
          failCount: Number(row.fail_count),
          lastError: row.last_error as string | null,
          nextRunAt: row.next_run_at ? iso(row.next_run_at) : null,
        })),
        lastRun: run ? { startedAt: iso(run.started_at), finishedAt: iso(run.finished_at), stats: typeof run.stats === "string" ? JSON.parse(run.stats) : run.stats } : null,
      };
    },
  };
}

export type Store = ReturnType<typeof createStore>;
