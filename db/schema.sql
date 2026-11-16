-- Scout's own signal database. Applied at startup; every statement is safe to re-run.
-- "__SCHEMA__" is replaced with DB_SCHEMA (default "signals").

create schema if not exists __SCHEMA__;

-- What a campaign listens for.
create table if not exists __SCHEMA__.watches (
  id text primary key,
  workspace_id text not null,
  campaign_id text not null,
  keywords text[] not null default '{}',
  exclude_keywords text[] not null default '{}',
  -- Empty = every source this deployment runs.
  sources text[] not null default '{}',
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, campaign_id)
);

-- Where each (source, keyword) search left off. Shared by every workspace:
-- two customers watching the same keyword cost one fetch.
create table if not exists __SCHEMA__.cursors (
  source text not null,
  keyword text not null,
  last_seen_at timestamptz,
  last_run_at timestamptz,
  next_run_at timestamptz,
  fail_count integer not null default 0,
  last_error text,
  primary key (source, keyword)
);

-- A post or comment found on a network, stored once however many workspaces watch it.
create table if not exists __SCHEMA__.posts (
  id text primary key,
  source text not null,
  external_id text not null,
  kind text not null,
  url text not null,
  title text,
  body text not null default '',
  community text,
  parent_external_id text,
  author_handle text not null,
  author_name text,
  author_url text,
  author_bio text,
  author_website text,
  intent text not null,
  score integer not null,
  reason text not null,
  posted_at timestamptz not null,
  fetched_at timestamptz not null default now(),
  follow_until timestamptz,
  engagements_checked_at timestamptz
);
create index if not exists posts_posted_at on __SCHEMA__.posts (posted_at);
create index if not exists posts_author on __SCHEMA__.posts (source, lower(author_handle));
create index if not exists posts_follow on __SCHEMA__.posts (follow_until) where follow_until is not null;

create table if not exists __SCHEMA__.post_keywords (
  post_id text not null references __SCHEMA__.posts (id) on delete cascade,
  keyword text not null,
  primary key (post_id, keyword)
);
create index if not exists post_keywords_keyword on __SCHEMA__.post_keywords (keyword);

-- Who liked, reposted or replied to a post, where the network shows it.
create table if not exists __SCHEMA__.engagements (
  id text primary key,
  post_id text not null references __SCHEMA__.posts (id) on delete cascade,
  kind text not null,
  actor_handle text not null,
  actor_name text,
  actor_url text,
  actor_bio text,
  actor_website text,
  body text,
  url text,
  intent text,
  score integer not null default 0,
  reason text,
  occurred_at timestamptz,
  fetched_at timestamptz not null default now()
);
create index if not exists engagements_post on __SCHEMA__.engagements (post_id);
create index if not exists engagements_actor on __SCHEMA__.engagements (lower(actor_handle));

-- "This person showed intent", for one campaign.
create table if not exists __SCHEMA__.signals (
  id text primary key,
  watch_id text not null references __SCHEMA__.watches (id) on delete cascade,
  post_id text not null references __SCHEMA__.posts (id) on delete cascade,
  engagement_id text references __SCHEMA__.engagements (id) on delete cascade,
  keyword text not null,
  kind text not null,
  intent text not null,
  score integer not null,
  reason text not null,
  status text not null default 'new',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists signals_watch on __SCHEMA__.signals (watch_id, created_at desc);
create index if not exists signals_post on __SCHEMA__.signals (post_id);

-- People who asked not to be tracked. source '*' = on every network.
create table if not exists __SCHEMA__.opt_outs (
  source text not null,
  handle text not null,
  created_at timestamptz not null default now(),
  primary key (source, handle)
);

-- Requests made per source per UTC day, to stay inside daily quotas.
create table if not exists __SCHEMA__.usage (
  bucket text not null,
  day date not null,
  requests integer not null default 0,
  primary key (bucket, day)
);

-- Makes sure only one collection cycle runs at a time.
create table if not exists __SCHEMA__.leases (
  name text primary key,
  holder text not null,
  expires_at timestamptz not null
);

create table if not exists __SCHEMA__.runs (
  id text primary key,
  started_at timestamptz not null,
  finished_at timestamptz not null,
  stats jsonb not null
);

-- Only this service (the database owner) reads these tables. Row-level security
-- with no policies keeps Supabase's public API roles out even if the schema is exposed.
alter table __SCHEMA__.watches enable row level security;
alter table __SCHEMA__.cursors enable row level security;
alter table __SCHEMA__.posts enable row level security;
alter table __SCHEMA__.post_keywords enable row level security;
alter table __SCHEMA__.engagements enable row level security;
alter table __SCHEMA__.signals enable row level security;
alter table __SCHEMA__.opt_outs enable row level security;
alter table __SCHEMA__.usage enable row level security;
alter table __SCHEMA__.leases enable row level security;
alter table __SCHEMA__.runs enable row level security;

-- Added with the AI intent check: who judged the item, and a company the author named.
alter table __SCHEMA__.posts add column if not exists judged_by text not null default 'rules';
alter table __SCHEMA__.posts add column if not exists author_company text;
alter table __SCHEMA__.engagements add column if not exists judged_by text not null default 'rules';
alter table __SCHEMA__.engagements add column if not exists actor_company text;

-- Dismissing a signal mutes that person for that campaign: no new signals from them.
create table if not exists __SCHEMA__.mutes (
  watch_id text not null references __SCHEMA__.watches (id) on delete cascade,
  source text not null,
  handle text not null,
  created_at timestamptz not null default now(),
  primary key (watch_id, source, handle)
);
alter table __SCHEMA__.mutes enable row level security;
