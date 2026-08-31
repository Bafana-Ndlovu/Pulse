#!/usr/bin/env node
/**
 * Pulse — the fetch script.
 *
 * Gets live data from two free APIs and saves it to Supabase:
 *   1. USGS       — every earthquake recorded today
 *   2. Open-Meteo — the weather at those spots right now
 *
 * Safe to run over and over: UPSERT updates rows instead of duplicating them.
 *
 *   npm run fetch      save to Supabase (needs .env)
 *   npm run fetch:dry  fetch only, write nothing to the database
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { describeWeather } from '../src/weather-codes.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DRY_RUN = process.argv.includes('--dry-run')

// How many quakes get a weather lookup. The feed can be 250+ events, and we
// only need weather for the ones the board leads with.
const WEATHER_LOOKUP_LIMIT = 25

const USGS_FEED = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson'

// Reads the .env file, so we don't need an extra package just for that.

function loadEnv() {
  const path = join(ROOT, '.env')
  if (!existsSync(path)) return
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!(key in process.env)) process.env[key] = value
  }
}


// 1. Earthquakes

/**
 * Turn one earthquake from the API into one table row.
 *
 * Three things to watch out for:
 *   - id sits on the feature, not inside properties
 *   - coordinates are [longitude, latitude, depth] — longitude FIRST
 *   - times are epoch milliseconds, not text dates
 */
function toEarthquakeRow(feature) {
  const p = feature.properties ?? {}
  const [longitude, latitude, depthKm] = feature.geometry?.coordinates ?? []

  // No id means nothing for UPSERT to match on, and no coordinates means no
  // weather lookup. Skip those.
  if (!feature.id || typeof latitude !== 'number' || typeof longitude !== 'number') {
    return null
  }

  return {
    id: feature.id,
    magnitude: typeof p.mag === 'number' ? p.mag : null,
    mag_type: p.magType ?? null,
    place: p.place ?? null,
    latitude,
    longitude,
    depth_km: typeof depthKm === 'number' ? depthKm : null,
    occurred_at: new Date(p.time).toISOString(),
    updated_at: new Date(p.updated ?? p.time).toISOString(),
    felt_reports: typeof p.felt === 'number' ? p.felt : null,
    alert_level: p.alert ?? null,
    tsunami: p.tsunami === 1,
    significance: typeof p.sig === 'number' ? p.sig : null,
    event_type: p.type ?? null,
    usgs_url: p.url ?? null,
    ingested_at: new Date().toISOString(),
  }
}

async function fetchEarthquakes() {
  const response = await fetch(USGS_FEED)
  if (!response.ok) {
    throw new Error(`USGS returned ${response.status} ${response.statusText}`)
  }

  const feed = await response.json()
  const rows = []
  let skipped = 0

  for (const feature of feed.features ?? []) {
    const row = toEarthquakeRow(feature)
    if (row) rows.push(row)
    else skipped += 1
  }

  if (skipped > 0) console.log(`   (skipped ${skipped} feature(s) with no id or no coordinates)`)
  return rows
}

// 2. Weather at each earthquake

/**
 * Open-Meteo's time ("2026-08-28T19:30") has no timezone on it, so by itself
 * it doesn't point to a real moment. Add the offset it also sends to fix that.
 */
function toInstant(localTime, utcOffsetSeconds) {
  const asIfUtc = Date.parse(`${localTime}:00Z`)
  if (Number.isNaN(asIfUtc)) return new Date().toISOString()
  return new Date(asIfUtc - (utcOffsetSeconds ?? 0) * 1000).toISOString()
}

/**
 * Build our own id for a weather reading.
 *
 * Open-Meteo sends no id, so UPSERT has nothing to match on. We make one from
 * the quake id plus the hour:
 *
 *   ci41538288@2026-08-28T19
 *
 * Run the script twice in one hour and the row just updates. Next hour it adds
 * a new row, so we build up an hourly history.
 *
 * We use the quake id and not the coordinates, because during aftershocks lots
 * of quakes sit in the same spot and would overwrite each other.
 */
function weatherKey(earthquakeId, observedAtIso) {
  return `${earthquakeId}@${observedAtIso.slice(0, 13)}`
}

async function fetchWeatherFor(earthquakes) {
  if (earthquakes.length === 0) return []

  // One request for all the locations at once. Open-Meteo takes a list of
  // coordinates and answers in the same order.
  const url = new URL('https://api.open-meteo.com/v1/forecast')
  url.searchParams.set('latitude', earthquakes.map((e) => e.latitude).join(','))
  url.searchParams.set('longitude', earthquakes.map((e) => e.longitude).join(','))
  url.searchParams.set(
    'current',
    'temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code,is_day',
  )
  url.searchParams.set('timezone', 'auto')

  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Open-Meteo returned ${response.status} ${response.statusText}`)
  }

  // One location comes back as an object, many come back as an array.
  // Make it always an array.
  const payload = await response.json()
  const results = Array.isArray(payload) ? payload : [payload]

  const rows = []
  for (let i = 0; i < earthquakes.length; i++) {
    const quake = earthquakes[i]
    const result = results[i]
    const current = result?.current
    if (!quake || !current) continue

    const observedAt = toInstant(current.time, result.utc_offset_seconds)

    rows.push({
      id: weatherKey(quake.id, observedAt),
      earthquake_id: quake.id,
      // Save the quake's own coordinates, not the nearby grid point Open-Meteo
      // used, so the row shows where we actually asked about.
      latitude: quake.latitude,
      longitude: quake.longitude,
      observed_at: observedAt,
      temperature_c: current.temperature_2m ?? null,
      humidity_pct: current.relative_humidity_2m ?? null,
      wind_speed_kmh: current.wind_speed_10m ?? null,
      weather_code: current.weather_code ?? null,
      description: describeWeather(current.weather_code),
      is_day: current.is_day === 1,
      timezone: result.timezone ?? null,
      ingested_at: new Date().toISOString(),
    })
  }

  return rows
}

// 3. Saving to Supabase — the UPSERT

/**
 * Save the rows, in batches of 500.
 *
 * onConflict: 'id' means "if this id is already there, update it instead of
 * adding it again". Without it, every run would add every quake all over.
 *
 * ignoreDuplicates: false is the "update it" half. We want the update, because
 * USGS keeps correcting magnitudes after a quake first appears.
 */
async function upsert(supabase, table, rows, label) {
  if (rows.length === 0) {
    console.log(`   nothing to write to ${table}`)
    return 0
  }

  const CHUNK = 500
  let written = 0

  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK)
    const { error } = await supabase
      .from(table)
      .upsert(chunk, { onConflict: 'id', ignoreDuplicates: false })

    if (error) throw new Error(`UPSERT into ${table} failed: ${error.message}`)
    written += chunk.length
  }

  console.log(`   upserted ${written} ${label}`)
  return written
}

// Main — runs the whole thing, step by step

async function main() {
  loadEnv()

  const startedAt = Date.now()
  console.log(DRY_RUN ? 'Pulse fetch (dry run — no database writes)\n' : 'Pulse fetch\n')

  console.log('1. USGS — earthquakes in the last 24 hours')
  const earthquakes = await fetchEarthquakes()
  console.log(`   got ${earthquakes.length} events`)

  // Sort by magnitude first, so the limited weather lookups go to the biggest
  // quakes.
  const notable = [...earthquakes]
    .sort((a, b) => (b.magnitude ?? -99) - (a.magnitude ?? -99))
    .slice(0, WEATHER_LOOKUP_LIMIT)

  console.log(`\n2. Open-Meteo — current weather at the top ${notable.length} locations`)
  let weather = []
  try {
    weather = await fetchWeatherFor(notable)
    console.log(`   got ${weather.length} readings`)
  } catch (err) {
    // If weather fails we still keep the earthquakes, which matter more.
    console.warn(`   weather lookup failed, continuing without it: ${err.message}`)
  }

  // Also save a copy to a file, so the page works before Supabase is set up.
  const snapshot = {
    generated_at: new Date().toISOString(),
    source: 'USGS Earthquake API + Open-Meteo',
    earthquakes: earthquakes.map((quake) => {
      const reading = weather.find((w) => w.earthquake_id === quake.id)
      return {
        ...quake,
        temperature_c: reading?.temperature_c ?? null,
        humidity_pct: reading?.humidity_pct ?? null,
        wind_speed_kmh: reading?.wind_speed_kmh ?? null,
        weather_code: reading?.weather_code ?? null,
        weather_description: reading?.description ?? null,
        weather_is_day: reading?.is_day ?? null,
        weather_observed_at: reading?.observed_at ?? null,
      }
    }),
  }
  writeFileSync(join(ROOT, 'public', 'snapshot.json'), JSON.stringify(snapshot, null, 2))
  console.log('\n3. Wrote public/snapshot.json (offline copy for the page)')

  if (DRY_RUN) {
    console.log('\nDry run — skipping the database.')
    summarise(earthquakes, weather, startedAt)
    return
  }

  const url = process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key || url.includes('YOUR-PROJECT')) {
    console.error(
      '\nMissing Supabase credentials.\n' +
        'Copy .env.example to .env and fill in VITE_SUPABASE_URL and\n' +
        'SUPABASE_SERVICE_ROLE_KEY, or run `npm run fetch:dry` to skip the database.',
    )
    process.exitCode = 1
    return
  }

  const supabase = createClient(url, key, { auth: { persistSession: false } })

  console.log('\n4. UPSERT into Supabase')
  await upsert(supabase, 'earthquakes', earthquakes, 'earthquakes')
  // Weather goes second: each reading points at an earthquake, so the
  // earthquakes have to be saved first.
  await upsert(supabase, 'weather_snapshots', weather, 'weather readings')

  summarise(earthquakes, weather, startedAt)
}

// Prints a short report at the end, so you can see the run worked.
function summarise(earthquakes, weather, startedAt) {
  const withMag = earthquakes.filter((e) => e.magnitude !== null)
  const strongest = withMag.reduce((a, b) => (b.magnitude > a.magnitude ? b : a), withMag[0])

  console.log('\n--- summary ---')
  console.log(`earthquakes      ${earthquakes.length}`)
  console.log(`  above M4.0     ${withMag.filter((e) => e.magnitude >= 4).length}`)
  console.log(`  no magnitude   ${earthquakes.length - withMag.length}`)
  if (strongest) {
    console.log(`  strongest      M${strongest.magnitude} — ${strongest.place ?? 'unknown'}`)
  }
  console.log(`weather readings ${weather.length}`)
  console.log(`took             ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
}

main().catch((err) => {
  console.error(`\nFetch failed: ${err.message}`)
  process.exitCode = 1
})
