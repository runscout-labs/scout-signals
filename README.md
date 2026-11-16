# scout-signals

Scout's own social signal collector. It listens for a campaign's keywords on free public networks, keeps the posts that show buying intent, and serves them to the Scout backend as signals. It replaces renting this data from a provider.

It holds no Scout business logic: no leads, no enrichment, no outreach. The backend tells it what to watch and reads signals back.

## Networks

| Network | Needs | What Scout gets | Named likers |
|---|---|---|---|
| Hacker News | nothing | Stories and comments that mention a keyword; the author's own "about" text | No (votes are private) |
| Bluesky | nothing (a login is optional, see below) | Posts and replies; who liked, reposted and replied | Yes |
| Stack Exchange | nothing (a free key raises the quota) | New questions on chosen sites; the asker's linked site and location | No |
| Lemmy | nothing | Posts and comments on chosen instances | No |
| Mastodon | nothing | Public posts under a hashtag; who favourited, boosted and replied | Yes |
| YouTube | free API key | New videos about a keyword, then the comments under them | No (only a count) |

Not included, and why:

- **Reddit:** no commercial use without a contract, and the public API is closing (see `docs/research` in scout-backend).
- **X:** paid per record.
- **LinkedIn:** needs Unipile (paid); will be a later source.
- **GitHub:** its terms forbid using API data to send unsolicited email.
- **Dev.to, Product Hunt:** terms limit use to non-commercial.

## How it works

1. The backend registers a **watch** per campaign: keywords, optional exclude words, optional list of networks.
2. Every few minutes the service looks for (network, keyword) pairs that are due. A pair is shared by every campaign that watches it, so two customers watching "crm" cost one fetch.
3. The first search for a keyword looks back 7 days. Later searches take only posts newer than the newest one already seen, newest first, up to a cap.
4. Every result is re-checked locally (the networks match loosely), then judged by intent rules: asking for a recommendation, complaining about a tool, describing a problem, plain mention, or noise (promotion, hiring, too short). Only intent at or above `MIN_SIGNAL_SCORE` goes on.
5. **AI check (optional, needs `LLM_API_KEY`):** what the rules let through is read by a language model in batches of 8. It removes marketing written as a question, opinions, and keywords used in another sense, and notes a company the author names. In a live run it turned down 49 of 58 posts the rules had passed. If the model fails or the daily cap is reached, the rules' answer stands.
6. Intent posts are followed for a few days: people who like, repost or reply become signals too, at a lower score. People who do not qualify are not stored.
7. Dismissing a signal mutes that person for that campaign, so their next post does not come back.
8. A network that is down or rate-limited retries later with growing gaps (15 minutes, doubling, up to 6 hours) and never blocks the others. Daily quotas (Stack Exchange, YouTube) are counted in the database and never exceeded.
9. Raw posts are deleted after `RETENTION_DAYS` unless their signal became a lead. YouTube data is always deleted after 30 days, as its rules require.

Privacy rules built in:

- Only what a person made public themselves is stored. Identities are never guessed by matching usernames across sites.
- An opt-out deletes everything stored about a handle and blocks it from being stored again.
- Bots, deleted accounts, and Mastodon accounts that ask not to be indexed (`noindex`, `#nobot`) are skipped.
- The service only reads. It never posts, likes, follows or messages.

## API

Every request except `/health` is signed with the same scheme as scout-jobs (`x-scout-timestamp`, `x-scout-signature`, see `src/signing.ts`), using `SCOUT_SIGNALS_SECRET`.

| Method and path | What it does |
|---|---|
| `GET /health` | 200 when the database answers. Unsigned. |
| `GET /v1/sources` | Networks this deployment runs, what each shows, its limits. |
| `PUT /v1/watches` | Create or update a campaign's watch. Body: `{ workspaceId, campaignId, keywords[], excludeKeywords?[], sources?[], enabled? }`. Returns the watch and how many signals were filled in from posts already stored. |
| `GET /v1/watches?workspaceId=` | A workspace's watches. |
| `DELETE /v1/watches?workspaceId=&campaignId=` | Remove a watch and its signals. |
| `GET /v1/signals?workspaceId=` | Signals, newest first. Filters: `campaignId`, `status`, `source`, `minScore`, `since`, `hideDismissed=true`, `limit` (1-200), `before` (the `next` value of the previous page). |
| `GET /v1/signals/:id?workspaceId=` | One signal. |
| `PATCH /v1/signals/:id` | Body `{ workspaceId, status }`. Status: `new`, `lead_created`, `contacted`, `replied`, `dismissed`. `dismissed` also mutes that person for that campaign. |
| `GET /v1/usage?workspaceId=&days=` | A workspace's signals per day, per network and per status, and how many keywords it watches. |
| `POST /v1/opt-outs` | Body `{ handle, source? }`. Without `source` it applies to every network. |
| `POST /v1/collect` | Run a collection cycle now. 409 if one is running. |
| `GET /v1/stats` | Requests used today, posts and signals per network, failing searches, the last run. |

A signal looks like this:

```json
{
  "id": "3f1c…", "workspaceId": "…", "campaignId": "…",
  "source": "bluesky", "keyword": "crm",
  "kind": "post", "intent": "asking_recommendation", "score": 85,
  "reason": "Asks for a recommendation (\"can anyone recommend\"); asks a question",
  "status": "new", "createdAt": "…", "occurredAt": "…",
  "judgedBy": "ai",
  "person": { "handle": "jane.acme.com", "name": "Jane Doe", "url": "…", "bio": "…", "website": "https://jane.acme.com", "company": "Acme", "companyDomain": "jane.acme.com" },
  "text": "Can anyone recommend a CRM for a small agency?",
  "url": "https://bsky.app/profile/…/post/…",
  "post": { "kind": "post", "url": "…", "title": null, "text": "…", "community": null, "postedAt": "…", "author": { "handle": "…", "name": "…", "url": "…" } }
}
```

`kind` is what the person did: `post`, `comment`, `like`, `repost` or `reply`. For likes, reposts and replies, `person` is the engager and `post` is what they engaged with.

## Environment variables

Required:

| Name | Value |
|---|---|
| `DATABASE_URL` | Supabase **session pooler** connection string (the same one scout-jobs uses). |
| `SCOUT_SIGNALS_SECRET` | A random string of at least 32 characters. The backend needs the same value. |

Optional, to switch on more:

| Name | Effect |
|---|---|
| `LLM_API_KEY` | Turns the AI intent check on. Any OpenAI-compatible key; the backend's OpenRouter key works. |
| `LLM_MODEL` | Model for the AI check. [`openrouter/free`] Tested with `nvidia/nemotron-3-ultra-550b-a55b:free`. |
| `LLM_BASE_URL` | [`https://openrouter.ai/api/v1`] |
| `LLM_DAILY_REQUESTS` | Most model calls per day; each call reads up to 8 posts. [300] |
| `YOUTUBE_API_KEY` | Turns YouTube on. Free key from Google Cloud Console (enable "YouTube Data API v3"). |
| `STACKEXCHANGE_KEY` | Free key from stackapps.com. Raises the quota from 300 to 10,000 requests a day. |
| `BLUESKY_HANDLE`, `BLUESKY_APP_PASSWORD` | A Bluesky account and an app password (Settings > Privacy and security > App passwords). Makes search dependable; without it, search uses the open host, which sometimes refuses. |

Optional tuning (defaults in brackets):

| Name | Meaning |
|---|---|
| `SOURCES` | Comma list to narrow the networks, e.g. `hackernews,bluesky`. [all configured] |
| `STACKEXCHANGE_SITES` | Sites to search. [`softwarerecs,stackoverflow,webapps`] |
| `LEMMY_INSTANCES` | Instances to search. [`lemmy.world`] Empty turns Lemmy off. |
| `MASTODON_INSTANCES` | Instances to read. [`mastodon.social`] Empty turns Mastodon off. |
| `BLUESKY_SERVICE` | The login account's server. [`https://bsky.social`] |
| `COLLECT_INTERVAL_MINUTES` | How often a keyword is searched again. [180] |
| `COLLECT_ON_TIMER` | `false` to run only when `POST /v1/collect` is called. [true] |
| `TICK_SECONDS` | How often the timer checks for due work. [300] |
| `LOOKBACK_DAYS` | First-search look-back. [7] |
| `MAX_POSTS_PER_KEYWORD` | Cap per keyword per search. [50] |
| `FOLLOW_DAYS` | How long a post is re-checked for likes and replies. [3] |
| `MAX_FOLLOWED_POSTS_PER_CYCLE` | Posts re-checked per network per cycle. [40] |
| `MAX_ENGAGEMENTS_PER_POST` | Likers / reposters / repliers read per post. [100] |
| `MAX_PROFILES_PER_SEARCH` | Profile look-ups per search. [10] |
| `MIN_SIGNAL_SCORE` | Lowest score that becomes a signal. [40] |
| `RETENTION_DAYS` | Raw posts are deleted after this. [30] |
| `DB_SCHEMA` | Postgres schema for the tables. [`signals`] |
| `DATABASE_MAX_CONNECTIONS` | Pool size. [3] |
| `CONTACT_URL` | Shown in the User-Agent so a network can reach us. [`https://runscout.app`] |
| `PORT` | Set by Render. [10000] |

## Run locally

```bash
npm install
```

```bash
npm test
```

```bash
npm run live-check
```

`live-check` runs the real collector against the real networks with a throwaway in-process database, and prints what each network returned. Pass your own keywords: `npm run live-check -- "crm" "helpdesk"`.

To run the service: copy `.env.example` to `.env`, fill it in, then `node --env-file=.env src/main.ts`. The tables are created at startup.

## Deploy

`render.yaml` is a Render Blueprint for a free web service: Render > New > Blueprint > pick this repo, then fill in `DATABASE_URL` and `SCOUT_SIGNALS_SECRET`.

A free Render service sleeps without traffic, and the timer sleeps with it. Add `https://<service>.onrender.com/health` to the keep-alive ping that already wakes the backend and scout-jobs.

## Known limits

- Without `LLM_API_KEY` the intent check is rules only, and marketing posts written as questions get through. With it, quality depends on the model; a free model can be rate-limited, in which case the rules decide.
- Mastodon can only be read by hashtag, so a keyword finds posts tagged with it (`#crm`, `#salesautomation`), not every mention.
- YouTube allows 100 searches a day: each keyword is searched once a day, about 90 keywords in total.
- Stack Exchange without a key allows 300 requests a day: about 19 keywords at the default three sites.
- Terms change. Before relying on a network, re-read its terms; `docs/test-report.md` lists what was and was not checked.
