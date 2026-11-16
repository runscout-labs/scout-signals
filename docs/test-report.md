# Test report, 16 Nov 2026

Branch `feat/free-social-sources`. Node 25.9 on Windows; the service targets Node 22.18+.

## Result

| Check | Result |
|---|---|
| Type check (`npm run typecheck`) | Clean |
| Automated tests (`npm test`) | 78 of 78 pass |
| Live check against the real networks (`npm run live-check`) | 5 of 5 key-free networks OK |
| Real service process, driven over signed HTTP, real networks | 15 of 15 checks pass |
| YouTube against the real API | **Not run: no API key was available** |
| Bluesky search with a login | **Not run: no account was available** |

## Automated tests (78)

All run offline. Network answers are fixtures shaped like the real responses; the database is a real Postgres running in-process (PGlite).

- **Engine, 23 tests:** 7-day look-back on the first run; later runs take only newer posts; no duplicates even when a network repeats itself; per-keyword cap keeps the newest; loose matches, promotion and plain chatter never become signals; one fetch and one stored post for two workspaces; a failing network retries with doubling gaps and never blocks others; `Retry-After` respected; a crash in one network is contained; opted-out people never stored; opting out later deletes stored data; exclude words and per-campaign network choice; likers, reposters and repliers become signals and non-qualifying people are not stored; failed engagement reads are retried; video commenters (not uploaders) are the signal; daily quotas are never exceeded and waiting keywords go first next day; per-network minimum interval; profile look-ups only for people who qualify; retention keeps leads and deletes the rest; YouTube's hard 30-day delete; new watch filled from stored posts; only one cycle at a time; run stats recorded.
- **Networks, 14 tests:** request shape and response mapping for all six networks; Bluesky host fallback, login, expired-session renewal and wrong-password handling; Stack Exchange `backoff` honoured and error bodies detected; Lemmy and Mastodon skip bots, deleted items and people who opt out of indexing; YouTube disabled comments; API keys never appear in error messages; which networks run for which settings; configuration validation.
- **API, 10 tests:** signature required, fresh and bound to the exact path and body; input validation; watch create/update/delete; signals listing, filters and paging; a workspace cannot change another's signal; opt-out; stats; errors do not leak details.
- **Text and intent, 27 tests:** HTML to text; whole-word keyword matching, phrases and hashtags; 20 labelled example posts; score ordering and explanations.
- **Signing, 4 tests:** the same published vectors scout-jobs and the backend use.
- **Postgres driver, 1 test:** the whole flow through the real `pg` driver over a socket (arrays, timestamps, JSON), the way production reaches Supabase.

## Live check, 16 Nov 2026 17:53 UTC

Keywords `crm`, `project management`, `alternative to`; 7-day look-back; cap 50 per keyword; 43.7 seconds.

| Network | Searches | Failed | Posts matched | Author signals | Posts followed | Engager signals | Result |
|---|---|---|---|---|---|---|---|
| Hacker News | 3 | 0 | 83 | 28 | 0 | 0 | OK |
| Bluesky (no login) | 3 | 0 | 112 | 21 | 21 | 28 | OK |
| Stack Exchange (no key) | 3 | 0 | 2 | 1 | 0 | 0 | OK |
| Lemmy (lemmy.world) | 3 | 0 | 21 | 6 | 0 | 0 | OK |
| Mastodon (mastodon.social) | 3 | 0 | 47 | 4 | 2 | 1 | OK |

119 requests in total, none failed. A second cycle run straight after made no searches and added nothing, as intended.

## Real service process

`node src/main.ts` was started against a local socket database and called over signed HTTP: boots and `/health` is 200; unsigned request refused; sources listed; watch created; `POST /v1/collect` ran all five networks with no failures; a second collect during the first is refused with 409; signals served; an immediate second cycle fetched nothing; opt-out removed that person's signals; stats served.

This run found one bug, now fixed and covered by a test: two collection runs could overlap inside one process.

## What the testing showed about quality

- **Collection is solid.** Every network answered, results were de-duplicated, and quotas held.
- **The intent rules are a first filter, not a final one.** Reading the top signals by hand, real asks ("looking for an alternative to…", "which tool do you use for…") score highest, but marketing posts written as questions and opinion pieces also pass. Expect to need the AI pass (ticket 08) before these go to outreach.
- **Volume differs a lot by network.** Hacker News and Bluesky carry most of it. Stack Exchange is small but almost all real questions. Mastodon is hashtag-only.

## Terms: what was and was not checked

| Network | Checked | Finding |
|---|---|---|
| Hacker News | YC legal page (read in ticket 01 research) | Public API with no API terms; commercial use not addressed. Ask YC to be safe. |
| Bluesky | Developer guidelines and terms (ticket 01 research) | No ban on reading public posts; automated bulk interactions are spam. This service only reads. |
| Lemmy | lemmy.world terms, read 16 Nov 2026 | API use allowed "in good faith"; rules target bots that post or vote. Scraping and commercial reuse not addressed. |
| Mastodon | mastodon.social terms (effective 31 Aug 2026), keyword scan only | No clause on scraping, bots or automated access was found. Not a full legal read. |
| Stack Exchange | **Could not open the API terms page** | Unverified. From memory: apps are allowed, content is CC BY-SA and needs attribution (signals keep the link and author). Read the terms before launch. |
| YouTube | Developer policies (ticket 01 research) | Allowed with limits: 30-day storage (enforced here), no combining data from different content owners (a legal question for cross-channel scoring). |

Emailing a person found this way is a separate legal question (GDPR and similar) that this service does not answer.

---

# Addendum, 17 Nov 2026: AI intent check and feed features

Branch `feat/ai-intent-and-feed`.

| Check | Result |
|---|---|
| Type check | Clean |
| Automated tests | 93 of 93 pass (15 new) |
| Live check with the AI check on (`nvidia/nemotron-3-ultra-550b-a55b:free` through OpenRouter) | 5 of 5 networks OK, 13 model calls, none failed |

New tests cover: reading the model's answer (clean, fenced, wrapped in prose, wrong labels, unknown ids); request shape and the API key; the AI pass removing rule-passed noise; the AI's label replacing the rules'; batching; fallback to rules when the model fails or skips an item; the daily cap; replies judged with the post as context; videos never sent to the model; dismiss mutes a person for one campaign only and restore lifts it; one signal by id, workspace-scoped; usage totals; company-domain detection.

## Live result with the AI check

Same three keywords as before, 43.6 seconds.

| Network | Posts matched | Passed the rules, read by AI | Turned down by AI | Author signals left |
|---|---|---|---|---|
| Hacker News | 85 | 29 | 26 | 3 |
| Bluesky | 110 | 20 | 15 | 5 |
| Stack Exchange | 2 | 1 | 0 | 1 |
| Lemmy | 19 | 4 | 4 | 0 |
| Mastodon | 47 | 4 | 4 | 0 |

The rules alone gave 60 author signals on these keywords; with the AI check 9 are left. Read by hand, the 9 are mostly real ("What is the open source alternative to Entra?", "I'm breaking up with Adobe… couldn't find a viable alternative to Illustrator"). One is still a stretch (a comment speculating about a technology). The keywords used here are deliberately broad; a campaign's own keywords will be narrower.
