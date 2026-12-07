-- searchBAR database schema (Supabase / Postgres)
-- Mirrors the UML diagram: Bar, Review, Favorite, BarTip (stretch goal),
-- and the MusicType / Vibe / DayOfWeek enumerations.
-- Run this once in Supabase: Dashboard -> SQL Editor -> paste -> Run.

-- ---------- Enumerations ----------
create type music_type  as enum ('HIP_HOP', 'EDM', 'TOP_40', 'ROCK', 'COUNTRY', 'LATIN_MIXED');
create type vibe        as enum ('COLLEGE_BAR', 'UPSCALE', 'SPEAKEASY', 'RESTAURANT_BAR', 'CLUB');
create type day_of_week as enum ('MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN');

-- ---------- Users ----------
-- Supabase Auth already stores email + password hash in auth.users,
-- so we never store passwordHash ourselves. This table holds the
-- public profile (username) and links to the auth user.
create table profiles (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  username   text not null unique,
  created_at timestamptz not null default now()
);

-- ---------- Bar ----------
create table bars (
  bar_id       bigint generated always as identity primary key,
  bar_name     text not null unique,                 -- U R
  neighborhood text not null,                        -- R
  address      text not null unique,                 -- U R
  music_type   music_type not null,                  -- R
  vibe         vibe,                                 -- optional
  best_days    day_of_week[] not null
               check (cardinality(best_days) >= 1),  -- R, plural
  -- Not in the UML, but Leaflet needs coordinates to put pins on the map.
  latitude     double precision,
  longitude    double precision,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index bars_neighborhood_idx on bars (neighborhood);
create index bars_best_days_idx    on bars using gin (best_days);

-- ---------- Review ----------
create table reviews (
  review_id      bigint generated always as identity primary key,
  user_id        uuid   not null references profiles (user_id) on delete cascade,
  bar_id         bigint not null references bars (bar_id) on delete cascade,
  overall_rating int    not null check (overall_rating between 1 and 5),
  safety_rating  int    not null check (safety_rating  between 1 and 5),
  review_text    text,
  review_date    timestamptz not null default now()
);
create index reviews_bar_idx on reviews (bar_id);

-- ---------- Favorite ----------
create table favorites (
  user_id    uuid   not null references profiles (user_id) on delete cascade,
  bar_id     bigint not null references bars (bar_id) on delete cascade,
  saved_date date   not null default current_date,
  primary key (user_id, bar_id)
);

-- ---------- BarTip (stretch goal) ----------
create table bar_tips (
  tip_id   bigint generated always as identity primary key,
  user_id  uuid   not null references profiles (user_id) on delete cascade,
  bar_id   bigint not null references bars (bar_id) on delete cascade,
  tip_text text   not null
);

-- ---------- getAverageOverall() / getAverageSafety() ----------
create view bar_ratings as
select b.bar_id,
       round(avg(r.overall_rating)::numeric, 2) as avg_overall,
       round(avg(r.safety_rating)::numeric, 2)  as avg_safety,
       count(r.review_id)                       as review_count
from bars b
left join reviews r on r.bar_id = b.bar_id
group by b.bar_id;

-- ---------- Row Level Security ----------
-- Everyone (even logged out) can read bars and reviews.
-- Logged-in users can only write their own reviews/favorites/tips.
-- The ingestion script uses the service_role key, which bypasses RLS.
alter table profiles  enable row level security;
alter table bars      enable row level security;
alter table reviews   enable row level security;
alter table favorites enable row level security;
alter table bar_tips  enable row level security;

create policy "public read profiles" on profiles for select using (true);
create policy "own profile"          on profiles for all    using (auth.uid() = user_id) with check (auth.uid() = user_id);

create policy "public read bars"     on bars     for select using (true);

create policy "public read reviews"  on reviews  for select using (true);
create policy "own reviews"          on reviews  for all    using (auth.uid() = user_id) with check (auth.uid() = user_id);

create policy "own favorites"        on favorites for all   using (auth.uid() = user_id) with check (auth.uid() = user_id);

create policy "public read tips"     on bar_tips for select using (true);
create policy "own tips"             on bar_tips for all    using (auth.uid() = user_id) with check (auth.uid() = user_id);
