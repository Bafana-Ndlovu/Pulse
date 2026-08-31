# Pulse — a live world snapshot board

Every earthquake recorded on Earth in the last 24 hours, with the current
weather at the locations of the biggest ones. Live data, stored in Supabase,
read by a page that has no login.

**Data sources** (both free, neither needs an account):
deploy:https://pulse-flame-nu.vercel.app/ 

| Source | What it gives us |
|---|---|
| [USGS Earthquake API](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php) | Every seismic event worldwide in the past day |
| [Open-Meteo](https://open-meteo.com/) | Current conditions at any latitude/longitude |

---

## Running it

```bash
npm install
```

**1. Create the tables.** Open your Supabase project → SQL Editor → paste all of
[`db/schema.sql`](db/schema.sql) → Run.

**2. Add your credentials.** Copy `.env.example` to `.env` and fill in the three
values from Supabase → Project Settings → API.

```bash
cp .env.example .env
```

**3. Pull the data.**

```bash
npm run fetch
```

**4. Open the board.**

```bash
npm run dev
```

### Trying it without Supabase

`npm run fetch:dry` hits both live APIs and writes `public/snapshot.json`
without touching a database. The page falls back to that file when no
credentials are present, and shows a banner saying so, so a local snapshot can
never be mistaken for live database data.

---

## Why the tables are shaped the way they are

**The one-paragraph.** Neither API returns anything a table can store
directly, so both were reshaped rather than copied. USGS sends GeoJSON where
the event `id` sits outside `properties`, timestamps are epoch milliseconds,
and `geometry.coordinates` packs three different facts — longitude, latitude
and depth, in that surprising order — into one array; I split those into
`longitude`, `latitude` and `depth_km` columns and converted the epochs to
`timestamptz` so Postgres can actually sort and filter on time. The USGS event
id became the primary key because it is stable and unique, which is what makes
`ON CONFLICT (id) DO UPDATE` possible at all. Open-Meteo has the opposite
problem: it returns **no identifier of any kind**, so there is nothing to put
in `ON CONFLICT` and a naive script would duplicate every reading on every run
— I synthesised a key from what genuinely makes a reading unique, the event it
was taken for plus the hour it was taken in (`ci41538288@2026-08-28T19`), which
makes re-runs inside an hour update in place while the next hour inserts a new
row, so the table accumulates an hourly history instead of a pile of near
duplicates. Almost every column is nullable because the live feed genuinely is:
magnitude, `place`, `alert` and `felt` are missing on a large share of real
events, so only the fields the API always sends are `NOT NULL`, and I
deliberately left off a `check (magnitude >= 0)` because negative magnitudes are
real for very small quakes. Finally, the two tables are kept separate rather
than flattened into one wide row, because an earthquake and a weather reading
have different lifetimes — the quake happened once and is fixed, while the
weather at that spot keeps changing — and joining them in a view costs nothing
while merging them would have forced me to either duplicate quake data on every
reading or throw the history away.

### The specific reshaping decisions

| API gives | Stored as | Why |
|---|---|---|
| `feature.id` (top level, not in `properties`) | `id text primary key` | Stable and unique → the `ON CONFLICT` target |
| `properties.time` = `1787937348380` | `occurred_at timestamptz` | Epoch ms cannot be sorted or ranged in SQL usefully |
| `coordinates: [lon, lat, depth]` | three columns | One array holding three unrelated facts, longitude first |
| `properties.tsunami` = `0` / `1` | `boolean` | It is a flag, not a number |
| `properties.mag` = `null` sometimes | nullable `numeric(4,2)` | Small and under-review events have no magnitude yet |
| Open-Meteo: *no id at all* | synthesised `id` | Without one, UPSERT has nothing to conflict on |
| Open-Meteo `current.time` = `"2026-08-28T19:30"` | `timestamptz` | Local wall-clock with no offset is not an instant; combined with `utc_offset_seconds` |
| Open-Meteo `weather_code` = `3` | `weather_code` **and** `description` | Integer kept as source of truth, label stored beside it so the page needs no lookup table |

### Indexes

The board's two real queries are "most recent first" and "magnitude above X",
so those are exactly the two indexes:

```sql
create index earthquakes_occurred_at_idx on earthquakes (occurred_at desc);
create index earthquakes_magnitude_idx   on earthquakes (magnitude desc nulls last);
```

---

## The UPSERT

```js
await supabase
  .from('earthquakes')
  .upsert(chunk, { onConflict: 'id', ignoreDuplicates: false })
```

which is the JS form of:

```sql
insert into earthquakes (id, magnitude, place, ...)
values (...)
on conflict (id) do update set
  magnitude = excluded.magnitude,
  ...;
```

`ignoreDuplicates: false` matters. Set to `true` it becomes `DO NOTHING`, and
the script would silently discard USGS's own corrections — magnitudes get
revised for hours after an event first appears, and `updated_at` is how we know
a re-fetch actually carried new information. We want the update.

Run `npm run fetch` twice in a row and the row count does not move.

---

## No login system, but not no access control

The brief asks for something without a login. That is not the same as leaving
the database open:

- **RLS is enabled** on both tables.
- The **anon** role is granted `SELECT` and nothing else, so the browser can
  read the board but cannot write to it.
- The **service_role** key, which bypasses RLS, is used only by the fetch
  script and never reaches the browser. It is in `.env`, which is gitignored.

That is why the anon key in `VITE_SUPABASE_ANON_KEY` is safe to ship in the
front-end bundle: on its own it can only read public data.

---

## Stretch goal — both sources in one query

`earthquakes_with_weather` is a view that LEFT JOINs the two tables:

```sql
create or replace view earthquakes_with_weather as
select distinct on (e.id)
  e.*, w.temperature_c, w.description as weather_description, ...
from earthquakes e
left join weather_snapshots w on w.earthquake_id = e.id
order by e.id, w.observed_at desc nulls last;
```

- **LEFT** join, so an earthquake still appears when its weather lookup has not
  run or failed.
- **DISTINCT ON** keeps only the most recent reading per event, since the same
  event accumulates one snapshot per hour.

The page reads this view, so each card shows the quake and the conditions at
that spot together — for example a M4.6 at 131 km depth under Ollagüe, Chile
next to `-1°C, clear sky`.

---

## Filters and sorting

Four controls, and where each one runs:

| Control | Runs where | Why |
|---|---|---|
| Minimum magnitude | **Database** (`.gte('magnitude', n)`) | Decides which rows need to travel at all |
| Place contains | **Database** (`.ilike('place', '%x%')`) | Same |
| Sort by | **Database** (`.order(...)`) | Served by the indexes above |
| Earthquakes only / Tsunami flag | Browser | Cheap booleans on rows already in memory; a round trip would buy nothing |

In snapshot mode the identical rules are applied in JavaScript so both modes
agree.

---

## Project layout

```
pulse/
├── db/schema.sql              CREATE TABLE, indexes, the view, and RLS policies
├── scripts/fetch-pulse.mjs    fetches both APIs and UPSERTs into Supabase
├── index.html                 the board
├── src/
│   ├── main.js                rendering, filters, stats
│   ├── data.js                Supabase query + snapshot fallback
│   ├── weather-codes.js       WMO code → label + icon (shared by script and page)
│   └── style.css
└── public/snapshot.json       written by the fetch script; offline demo copy
```

---

## Submission checklist

- **Database schema** → [`db/schema.sql`](db/schema.sql)
- **Fetch script** → [`scripts/fetch-pulse.mjs`](scripts/fetch-pulse.mjs)
- **Working webpage** → `npm run dev`
- **Why the table is designed that way** → check the paragraph above.
- **Stretch goal** → the `earthquakes_with_weather` view, shown on every card
