import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import { classify, engagementScore, type Classification } from "./intent.ts";
import { log } from "./log.ts";
import { SourceError, sleep as realSleep } from "./sources/http.ts";
import type { Author, FoundEngagement, FoundPost, Source } from "./sources/types.ts";
import { postId, type Store, type Watch } from "./store.ts";
import { matchesKeyword, truncate } from "./text.ts";

export type CollectorSettings = Pick<
  Config,
  | "collectIntervalMinutes"
  | "lookbackDays"
  | "maxPostsPerKeyword"
  | "followDays"
  | "maxEngagementsPerPost"
  | "maxFollowedPostsPerCycle"
  | "maxProfilesPerSearch"
  | "retentionDays"
  | "minSignalScore"
>;

export type CollectorDeps = {
  store: Store;
  sources: Source[];
  settings: CollectorSettings;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Pause between two calls to the same network. */
  pauseMs?: number;
  /** A cycle stops starting new work after this long. */
  maxCycleMs?: number;
  quiet?: boolean;
};

export type SourceStats = {
  searches: number;
  skippedNotDue: number;
  skippedBudget: number;
  failed: number;
  postsFound: number;
  postsNew: number;
  signals: number;
  postsFollowed: number;
  engagementsNew: number;
  errors: string[];
};

export type CycleStats = {
  startedAt: string;
  finishedAt: string;
  watches: number;
  deletedPosts: number;
  sources: Record<string, SourceStats>;
};

const MAX_BODY_CHARS = 4000;
const DAY_MS = 86_400_000;
const FIRST_RETRY_MINUTES = 15;
const MAX_RETRY_MINUTES = 6 * 60;

const optOutKey = (source: string, handle: string) => `${source}\n${handle.toLowerCase()}`;

function isOptedOut(optOuts: Set<string>, source: string, handle: string) {
  return optOuts.has(optOutKey(source, handle)) || optOuts.has(optOutKey("*", handle));
}

function isExcluded(watch: Watch, text: string) {
  return watch.excludeKeywords.some((keyword) => matchesKeyword(text, keyword));
}

function isSignal(classification: { intent: string; score: number }, minScore: number) {
  return classification.intent !== "noise" && classification.score >= minScore;
}

/** Posts carry their title; comments are judged on the commenter's own words only. */
function ownWords(post: FoundPost) {
  return post.kind === "post" && post.title ? `${post.title}\n${post.text}` : post.text;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One collection cycle: for every (network, keyword) some campaign watches and
 * that is due, search for new posts, keep the ones that show intent, then look
 * at who engaged with the posts being followed.
 *
 * A network that is down or rate-limited only delays its own keywords.
 */
export async function runCycle(deps: CollectorDeps): Promise<CycleStats> {
  const { store, sources, settings } = deps;
  const clock = deps.now ?? (() => new Date());
  const pause = deps.sleep ?? realSleep;
  const pauseMs = deps.pauseMs ?? 250;
  const started = clock();
  const deadline = Date.now() + (deps.maxCycleMs ?? 20 * 60_000);
  const now = started;

  const [watches, optOuts, cursors] = await Promise.all([store.listWatches({ enabledOnly: true }), store.optOuts(), store.cursors()]);

  // source -> keyword -> the watches that want it
  const wanted = new Map<string, Map<string, Watch[]>>();
  for (const source of sources) wanted.set(source.name, new Map());
  for (const watch of watches) {
    for (const source of sources) {
      if (watch.sources.length && !watch.sources.includes(source.name)) continue;
      const keywords = wanted.get(source.name)!;
      for (const keyword of watch.keywords) keywords.set(keyword, [...(keywords.get(keyword) ?? []), watch]);
    }
  }

  const stats: CycleStats = { startedAt: started.toISOString(), finishedAt: "", watches: watches.length, deletedPosts: 0, sources: {} };

  async function saveSignals(watchers: Watch[], text: string, signal: Omit<Parameters<Store["insertSignal"]>[0], "watchId">, counters: SourceStats) {
    for (const watch of watchers) {
      if (isExcluded(watch, text)) continue;
      if (await store.insertSignal({ ...signal, watchId: watch.id }, now)) counters.signals++;
    }
  }

  async function searchKeyword(source: Source, keyword: string, watchers: Watch[], counters: SourceStats) {
    const cursor = cursors.get(`${source.name}\n${keyword}`);
    if (cursor?.nextRunAt && cursor.nextRunAt > now) {
      counters.skippedNotDue++;
      return;
    }
    const { searchesPerDay, searchCost } = source.limits;
    if (searchesPerDay !== undefined && !(await store.takeBudget(`${source.name}:search`, now, searchCost, searchesPerDay))) {
      counters.skippedBudget++;
      return;
    }
    const since = cursor?.lastSeenAt ?? new Date(now.getTime() - settings.lookbackDays * DAY_MS);
    const intervalMinutes = Math.max(settings.collectIntervalMinutes, source.limits.minSearchIntervalMinutes ?? 0);
    counters.searches++;

    let found: FoundPost[];
    try {
      found = await source.search(keyword, { since, limit: settings.maxPostsPerKeyword });
    } catch (error) {
      const failCount = cursor?.failCount ?? 0;
      const retryAfter = error instanceof SourceError ? error.retryAfterSeconds : undefined;
      const waitMinutes = Math.max(Math.min(FIRST_RETRY_MINUTES * 2 ** failCount, MAX_RETRY_MINUTES), Math.ceil((retryAfter ?? 0) / 60));
      await store.cursorFailed(source.name, keyword, errorText(error), now, new Date(now.getTime() + waitMinutes * 60_000));
      counters.failed++;
      counters.errors.push(`${keyword}: ${errorText(error)}`);
      if (!deps.quiet) log("warn", "search failed", { source: source.name, keyword, error, retryInMinutes: waitMinutes });
      return;
    }

    // Small allowance for clocks that run ahead; never move the cursor into the future.
    const latest = new Date(now.getTime() + 10 * 60_000);
    const inWindow = found.filter((post) => post.postedAt > since && post.postedAt <= latest);
    const matching = inWindow
      .filter((post) => matchesKeyword(`${post.title ?? ""}\n${post.text}`, keyword))
      .filter((post) => !isOptedOut(optOuts, source.name, post.author.handle))
      .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())
      .slice(0, settings.maxPostsPerKeyword);
    counters.postsFound += matching.length;

    const known = await store.existingPosts(matching.map((post) => postId(source.name, post.externalId)));
    let profilesLeft = settings.maxProfilesPerSearch;

    for (const post of matching) {
      const id = postId(source.name, post.externalId);
      const text = ownWords(post);
      let classification: Classification | undefined = known.get(id);
      if (!classification) {
        classification = classify(text);
        const worthy = isSignal(classification, settings.minSignalScore);
        let author: Author = post.author;
        if (worthy && !source.followEveryPost && source.profile && profilesLeft > 0) {
          profilesLeft--;
          author = await withProfile(source, author);
        }
        const follow = Boolean(source.engagements) && settings.followDays > 0 && (worthy || source.followEveryPost);
        const inserted = await store.insertPost(
          {
            id,
            source: source.name,
            externalId: post.externalId,
            kind: post.kind,
            url: post.url,
            title: post.title ? truncate(post.title, 500) : null,
            body: truncate(post.text, MAX_BODY_CHARS),
            community: post.community ?? null,
            parentExternalId: post.parentExternalId ?? null,
            authorHandle: author.handle,
            authorName: author.name || null,
            authorUrl: author.url ?? null,
            authorBio: author.bio ? truncate(author.bio, 1000) : null,
            authorWebsite: author.website ?? null,
            intent: classification.intent,
            score: classification.score,
            reason: classification.reason,
            postedAt: post.postedAt,
            followUntil: follow ? new Date(post.postedAt.getTime() + settings.followDays * DAY_MS) : null,
          },
          now,
        );
        if (inserted) counters.postsNew++;
      }
      await store.addPostKeyword(id, keyword);
      // On networks where the post is only context (a video), its uploader is not a signal.
      if (!source.followEveryPost && isSignal(classification, settings.minSignalScore)) {
        await saveSignals(watchers, text, { postId: id, engagementId: null, keyword, kind: post.kind, intent: classification.intent, score: classification.score, reason: classification.reason }, counters);
      }
    }

    const newest = inWindow.reduce((max, post) => (post.postedAt > max ? post.postedAt : max), since);
    await store.cursorSucceeded(source.name, keyword, newest > now ? now : newest, now, new Date(now.getTime() + intervalMinutes * 60_000));
  }

  /** Bio and linked site, if the network has them. A failure here never fails the search. */
  async function withProfile(source: Source, author: Author): Promise<Author> {
    const { readsPerDay } = source.limits;
    if (readsPerDay !== undefined && !(await store.takeBudget(`${source.name}:read`, now, 1, readsPerDay))) return author;
    try {
      const extra = await source.profile!(author);
      return {
        ...author,
        name: author.name || extra.name,
        bio: extra.bio ?? author.bio,
        website: extra.website ?? author.website,
      };
    } catch {
      return author;
    } finally {
      await pause(pauseMs);
    }
  }

  async function followPosts(source: Source, counters: SourceStats) {
    if (!source.engagements || settings.followDays <= 0) return;
    const intervalMs = settings.collectIntervalMinutes * 60_000;
    const due = await store.postsToFollow(now, [source.name], new Date(now.getTime() - intervalMs + 60_000), settings.maxFollowedPostsPerCycle);
    const watchersByKeyword = wanted.get(source.name)!;
    for (const post of due) {
      if (Date.now() > deadline) return;
      const { readsPerDay } = source.limits;
      if (readsPerDay !== undefined && !(await store.takeBudget(`${source.name}:read`, now, 1, readsPerDay))) return;
      let engagements: FoundEngagement[];
      try {
        engagements = await source.engagements(post, { limit: settings.maxEngagementsPerPost });
      } catch (error) {
        counters.errors.push(`follow ${post.externalId}: ${errorText(error)}`);
        if (error instanceof SourceError && (error.status === 429 || error.status === 403)) return;
        continue;
      } finally {
        await pause(pauseMs);
      }
      counters.postsFollowed++;
      const keywords = await store.postKeywords(post.id);
      const watchers = [...new Map(keywords.flatMap((keyword) => (watchersByKeyword.get(keyword) ?? []).map((watch) => [watch.id, { watch, keyword }] as const))).values()];

      for (const engagement of engagements.slice(0, settings.maxEngagementsPerPost * 3)) {
        const handle = engagement.actor.handle;
        if (!handle || handle.toLowerCase() === post.authorHandle.toLowerCase() || isOptedOut(optOuts, source.name, handle)) continue;
        let judged: { intent: Classification["intent"] | "engaged"; score: number; reason: string };
        let id: string;
        if (engagement.kind === "reply") {
          if (!engagement.text || !engagement.externalId) continue;
          judged = classify(engagement.text);
          id = `${post.id}|reply|${engagement.externalId}`;
        } else {
          // Liking a video or a noise post says nothing; liking an intent post is a weak signal.
          if (source.followEveryPost || post.intent === "noise") continue;
          const action = engagement.kind === "like" ? "Liked" : "Reposted";
          judged = { intent: "engaged", score: engagementScore(engagement.kind, post.score), reason: `${action} a post that ${post.reason.charAt(0).toLowerCase()}${post.reason.slice(1)}` };
          id = `${post.id}|${engagement.kind}|${handle.toLowerCase()}`;
        }
        // Only people who qualify are stored at all.
        if (!isSignal(judged, settings.minSignalScore)) continue;
        const inserted = await store.insertEngagement(
          {
            id,
            postId: post.id,
            kind: engagement.kind,
            actorHandle: handle,
            actorName: engagement.actor.name || null,
            actorUrl: engagement.actor.url ?? null,
            actorBio: engagement.actor.bio ? truncate(engagement.actor.bio, 1000) : null,
            actorWebsite: engagement.actor.website ?? null,
            body: engagement.text ? truncate(engagement.text, MAX_BODY_CHARS) : null,
            url: engagement.url ?? null,
            intent: judged.intent,
            score: judged.score,
            reason: judged.reason,
            occurredAt: engagement.occurredAt ?? null,
          },
          now,
        );
        if (inserted) counters.engagementsNew++;
        for (const { watch, keyword } of watchers) {
          await saveSignals([watch], engagement.text ?? "", { postId: post.id, engagementId: id, keyword, kind: engagement.kind, intent: judged.intent, score: judged.score, reason: judged.reason }, counters);
        }
      }
      await store.markEngagementsChecked(post.id, now);
    }
  }

  await Promise.all(
    sources.map(async (source) => {
      const counters: SourceStats = { searches: 0, skippedNotDue: 0, skippedBudget: 0, failed: 0, postsFound: 0, postsNew: 0, signals: 0, postsFollowed: 0, engagementsNew: 0, errors: [] };
      stats.sources[source.name] = counters;
      try {
        // Least recently searched first, so a tight daily budget is shared by all keywords in turn.
        const lastRun = (keyword: string) => cursors.get(`${source.name}
${keyword}`)?.lastRunAt?.getTime() ?? 0;
        const queue = [...wanted.get(source.name)!].sort(([a], [b]) => lastRun(a) - lastRun(b));
        for (const [keyword, watchers] of queue) {
          if (Date.now() > deadline) break;
          const before = counters.searches;
          await searchKeyword(source, keyword, watchers, counters);
          if (counters.searches > before) await pause(pauseMs);
        }
        await followPosts(source, counters);
      } catch (error) {
        // A bug or a database error in one source must not stop the others.
        counters.errors.push(errorText(error));
        if (!deps.quiet) log("error", "source cycle failed", { source: source.name, error });
      }
      counters.errors = counters.errors.slice(0, 20);
    }),
  );

  stats.deletedPosts = await store.deleteOldData(
    now,
    settings.retentionDays,
    sources.flatMap((source) => (source.limits.hardRetentionDays ? [{ source: source.name, days: source.limits.hardRetentionDays }] : [])),
  );
  const finished = clock();
  stats.finishedAt = finished.toISOString();
  await store.recordRun(randomUUID(), started, finished, stats);
  return stats;
}

const LEASE = "collector";

/** Runs a cycle unless one is already running (here or on another instance). */
export async function collectOnce(deps: CollectorDeps, holder: string): Promise<CycleStats | null> {
  const clock = deps.now ?? (() => new Date());
  // Each run holds the lease under its own name, so two runs in one process exclude each other too.
  const run = `${holder}:${randomUUID()}`;
  if (!(await deps.store.acquireLease(LEASE, run, clock(), 30 * 60))) return null;
  try {
    return await runCycle(deps);
  } finally {
    await deps.store.releaseLease(LEASE, run).catch(() => undefined);
  }
}

/**
 * A new or changed watch gets signals straight away from posts already stored
 * for its keywords, instead of waiting for people to post again.
 */
export async function backfillWatch(deps: Pick<CollectorDeps, "store" | "sources" | "settings">, watch: Watch, now: Date) {
  if (!watch.enabled) return 0;
  const { store, sources, settings } = deps;
  const usable = new Set(sources.filter((source) => !source.followEveryPost).map((source) => source.name));
  const posts = await store.postsForKeywords(watch.keywords, new Date(now.getTime() - settings.lookbackDays * DAY_MS), 500);
  let created = 0;
  for (const post of posts) {
    if (!usable.has(post.source) || (watch.sources.length && !watch.sources.includes(post.source))) continue;
    if (!isSignal(post, settings.minSignalScore)) continue;
    const text = post.kind === "post" && post.title ? `${post.title}\n${post.body}` : post.body;
    if (isExcluded(watch, text)) continue;
    if (await store.insertSignal({ watchId: watch.id, postId: post.id, engagementId: null, keyword: post.keyword, kind: post.kind, intent: post.intent, score: post.score, reason: post.reason }, now)) created++;
  }
  return created;
}
