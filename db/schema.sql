-- Pulse database setup.
-- Run this whole file once in the Supabase SQL Editor.

-- ---------------------------------------------------------------------------
-- 1. EARTHQUAKES — from the USGS API
-- ---------------------------------------------------------------------------
-- The API data does not match a table, so we reshape it:
--   * id lives at the top of the feature, not inside "properties"
--   * times arrive as epoch milliseconds, we store real timestamps
--   * coordinates arrive as one array [lon, lat, depth] — we split it up
--   * tsunami arrives as 0 or 1 — we store true/false
-- ---------------------------------------------------------------------------
create table if not exists earthquakes (
  -- The USGS id. Also what UPSERT matches on, so we never duplicate a quake.
  id             text primary key,

  -- Nullable: tiny quakes have no magnitude yet. No "must be positive" check,
  -- because magnitudes really can be negative.
  magnitude      numeric(4, 2),
  mag_type       text,

  place          text,
  latitude       numeric(9, 6) not null,
  longitude      numeric(9, 6) not null,
  depth_km       numeric(7, 3),

  -- When it happened vs when USGS last corrected the record.
  occurred_at    timestamptz not null,
  updated_at     timestamptz not null,

  felt_reports   integer,
  alert_level    text check (alert_level in ('green', 'yellow', 'orange', 'red')),
  tsunami        boolean not null default false,
  significance   integer,

  -- The feed also carries quarry blasts, so we keep the type to filter them.
  event_type     text,
  usgs_url       text,

  -- Our own column: when the script last wrote this row.
  ingested_at    timestamptz not null default now()
);

-- Indexes for the two things the page sorts and filters by.
create index if not exists earthquakes_occurred_at_idx on earthquakes (occurred_at desc);
create index if not exists earthquakes_magnitude_idx   on earthquakes (magnitude desc nulls last);

-- ---------------------------------------------------------------------------
-- 2. WEATHER_SNAPSHOTS — from Open-Meteo
-- ---------------------------------------------------------------------------
-- Open-Meteo sends no id at all, so there is nothing for UPSERT to match on.
-- The script makes one instead, out of the quake id plus the hour:
--
--     ci41538288@2026-08-28T19
--
-- Same hour = same id = the row updates. New hour = new row. That gives us
-- one reading per hour instead of a pile of duplicates.
--
-- Also reshaped: Open-Meteo's time has no timezone attached, so the script
-- adds the offset before storing it.
-- ---------------------------------------------------------------------------
create table if not exists weather_snapshots (
  -- The made-up key described above.
  id               text primary key,

  -- Which quake this reading belongs to. Delete the quake, delete the reading.
  earthquake_id    text references earthquakes (id) on delete cascade,

  latitude         numeric(9, 6) not null,
  longitude        numeric(9, 6) not null,
  observed_at      timestamptz not null,

  temperature_c    numeric(4, 1),
  humidity_pct     integer,
  wind_speed_kmh   numeric(5, 1),

  -- Open-Meteo sends a number (3 = overcast). We keep the number and store
  -- the readable label next to it.
  weather_code     integer,
  description      text,
  is_day           boolean,
  timezone         text,

  ingested_at      timestamptz not null default now()
);

create index if not exists weather_earthquake_idx  on weather_snapshots (earthquake_id);
create index if not exists weather_observed_at_idx on weather_snapshots (observed_at desc);

-- ---------------------------------------------------------------------------
-- 3. STRETCH GOAL — both sources in one query
-- ---------------------------------------------------------------------------
-- LEFT JOIN so a quake still shows up even with no weather.
-- DISTINCT ON keeps only the newest reading per quake.
-- ---------------------------------------------------------------------------
create or replace view earthquakes_with_weather as
select distinct on (e.id)
  e.id,
  e.magnitude,
  e.mag_type,
  e.place,
  e.latitude,
  e.longitude,
  e.depth_km,
  e.occurred_at,
  e.updated_at,
  e.felt_reports,
  e.alert_level,
  e.tsunami,
  e.significance,
  e.event_type,
  e.usgs_url,
  e.ingested_at,
  w.temperature_c,
  w.humidity_pct,
  w.wind_speed_kmh,
  w.weather_code,
  w.description   as weather_description,
  w.is_day        as weather_is_day,
  w.observed_at   as weather_observed_at
from earthquakes e
left join weather_snapshots w on w.earthquake_id = e.id
order by e.id, w.observed_at desc nulls last;

-- ---------------------------------------------------------------------------
-- 4. NO LOGIN — but still read-only for visitors
-- ---------------------------------------------------------------------------
-- Anyone can read the board, nobody can write to it. The browser only gets
-- the anon key. The fetch script uses the service key, which stays on your
-- machine.
-- ---------------------------------------------------------------------------
alter table earthquakes       enable row level security;
alter table weather_snapshots enable row level security;

drop policy if exists "public read earthquakes" on earthquakes;
create policy "public read earthquakes"
  on earthquakes for select
  to anon, authenticated
  using (true);

drop policy if exists "public read weather" on weather_snapshots;
create policy "public read weather"
  on weather_snapshots for select
  to anon, authenticated
  using (true);

-- Views need the read granted separately.
grant select on earthquakes_with_weather to anon, authenticated;
