create table if not exists runs (
  id text primary key,
  viewer_key text not null,
  created_at timestamptz not null default now(),
  system_id text not null,
  system_name text not null,
  seed integer not null,
  budget integer not null,
  finding_count integer not null,
  result jsonb not null
);

create index if not exists runs_viewer_created on runs (viewer_key, created_at desc);
