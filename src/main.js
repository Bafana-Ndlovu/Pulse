import { loadEarthquakes, isSupabaseConfigured } from './data.js'
import { weatherIcon } from './weather-codes.js'

// Grab the bits of the page we update.
const board = document.querySelector('#board')
const statsEl = document.querySelector('#stats')
const bannerEl = document.querySelector('#mode-banner')
const countEl = document.querySelector('#result-count')

// And the controls the user changes.
const magnitudeInput = document.querySelector('#magnitude')
const magnitudeValue = document.querySelector('#magnitude-value')
const sortInput = document.querySelector('#sort')
const searchInput = document.querySelector('#search')
const quakesOnlyInput = document.querySelector('#quakes-only')
const tsunamiOnlyInput = document.querySelector('#tsunami-only')

// Formatting helpers

/** Turns a date into "3 hours ago", which suits a board about right now. */
function timeAgo(iso) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000)
  if (Number.isNaN(seconds)) return 'unknown'
  if (seconds < 60) return 'just now'

  const units = [
    ['minute', 60],
    ['hour', 3600],
    ['day', 86400],
  ]

  // Pick the biggest unit that still fits.
  let label = 'minute'
  let size = 60
  for (const [unitLabel, unitSize] of units) {
    if (seconds >= unitSize) {
      label = unitLabel
      size = unitSize
    }
  }

  const value = Math.floor(seconds / size)
  return `${value} ${label}${value === 1 ? '' : 's'} ago`
}

/** Which colour a card gets. These are the usual earthquake size groups. */
function magnitudeBand(magnitude) {
  if (magnitude === null || magnitude === undefined) return 'unknown'
  if (magnitude >= 6) return 'major'
  if (magnitude >= 5) return 'strong'
  if (magnitude >= 4) return 'moderate'
  if (magnitude >= 2.5) return 'light'
  return 'minor'
}

/** Turns -33.9, 18.4 into "33.90°S, 18.40°E". */
function formatCoordinates(latitude, longitude) {
  const lat = `${Math.abs(latitude).toFixed(2)}°${latitude >= 0 ? 'N' : 'S'}`
  const lon = `${Math.abs(longitude).toFixed(2)}°${longitude >= 0 ? 'E' : 'W'}`
  return `${lat}, ${lon}`
}

/** Makes API text safe to drop into HTML, so it can't break the page. */
function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  )
}

// Drawing the page

/** Builds the HTML for one earthquake card. */
function renderCard(quake) {
  const band = magnitudeBand(quake.magnitude)
  const magnitude = quake.magnitude === null ? '—' : Number(quake.magnitude).toFixed(1)

  // Only some quakes got a weather lookup, so this block is skipped when
  // there's no reading.
  const weather =
    quake.weather_description === null || quake.weather_description === undefined
      ? ''
      : `
        <div class="weather">
          <span class="weather__icon">${weatherIcon(quake.weather_code)}</span>
          <div class="weather__body">
            <strong>${Math.round(quake.temperature_c)}°C</strong>
            <span>${escapeHtml(quake.weather_description)}</span>
            <span class="weather__meta">
              ${quake.humidity_pct}% humidity · ${Math.round(quake.wind_speed_kmh)} km/h wind
              · ${quake.weather_is_day ? 'daytime' : 'night'}
            </span>
          </div>
        </div>`

  // Little badges. Each one only appears if that field has a value.
  const flags = [
    quake.tsunami ? '<span class="flag flag--tsunami">Tsunami flag</span>' : '',
    quake.alert_level
      ? `<span class="flag flag--alert flag--${escapeHtml(quake.alert_level)}">${escapeHtml(quake.alert_level)} alert</span>`
      : '',
    quake.felt_reports
      ? `<span class="flag">${quake.felt_reports} felt report${quake.felt_reports === 1 ? '' : 's'}</span>`
      : '',
    quake.event_type && quake.event_type !== 'earthquake'
      ? `<span class="flag">${escapeHtml(quake.event_type)}</span>`
      : '',
  ]
    .filter(Boolean)
    .join('')

  return `
    <article class="card card--${band}">
      <div class="card__magnitude">
        <span class="card__mag-value">${magnitude}</span>
        <span class="card__mag-type">${escapeHtml(quake.mag_type ?? 'mag')}</span>
      </div>

      <div class="card__body">
        <h2 class="card__place">${escapeHtml(quake.place ?? 'Location not reported')}</h2>
        <p class="card__meta">
          ${timeAgo(quake.occurred_at)}
          · ${formatCoordinates(Number(quake.latitude), Number(quake.longitude))}
          · ${quake.depth_km === null ? 'depth unknown' : `${Number(quake.depth_km).toFixed(1)} km deep`}
        </p>
        ${flags ? `<div class="card__flags">${flags}</div>` : ''}
        ${weather}
        <a class="card__link" href="${escapeHtml(quake.usgs_url)}" target="_blank" rel="noreferrer">
          View on USGS →
        </a>
      </div>
    </article>`
}

/** Draws the four summary boxes at the top. */
function renderStats(rows) {
  const withMagnitude = rows.filter((r) => r.magnitude !== null)
  const strongest = withMagnitude.reduce(
    (best, row) => (best === null || Number(row.magnitude) > Number(best.magnitude) ? row : best),
    null,
  )
  const mostRecent = rows.reduce(
    (latest, row) =>
      latest === null || Date.parse(row.occurred_at) > Date.parse(latest.occurred_at) ? row : latest,
    null,
  )

  const tiles = [
    { label: 'Events shown', value: rows.length },
    { label: 'Above M4.0', value: withMagnitude.filter((r) => Number(r.magnitude) >= 4).length },
    {
      label: 'Strongest',
      value: strongest ? `M${Number(strongest.magnitude).toFixed(1)}` : '—',
      detail: strongest?.place ?? '',
    },
    {
      label: 'Most recent',
      value: mostRecent ? timeAgo(mostRecent.occurred_at) : '—',
      detail: mostRecent?.place ?? '',
    },
  ]

  statsEl.innerHTML = tiles
    .map(
      (tile) => `
      <div class="stat">
        <span class="stat__label">${tile.label}</span>
        <span class="stat__value">${escapeHtml(tile.value)}</span>
        ${tile.detail ? `<span class="stat__detail">${escapeHtml(tile.detail)}</span>` : ''}
      </div>`,
    )
    .join('')
}

// Filters and loading

/**
 * The two checkboxes are handled here instead of in the database query.
 *
 * Magnitude, sort and search go to the database, because they decide which
 * rows need to be sent at all. The checkboxes are simple true/false checks on
 * rows we already have, so asking the database again would be a wasted trip.
 */
function applyLocalFilters(rows) {
  return rows.filter((row) => {
    if (quakesOnlyInput.checked && row.event_type !== 'earthquake') return false
    if (tsunamiOnlyInput.checked && !row.tsunami) return false
    return true
  })
}

// Counts the requests so we can tell which one is the newest.
let inFlight = 0

/** Loads the data and redraws everything. Runs whenever a control changes. */
async function refresh() {
  const request = ++inFlight
  const minMagnitude = Number(magnitudeInput.value)

  magnitudeValue.textContent = minMagnitude === 0 ? 'any' : `M${minMagnitude.toFixed(1)}+`
  board.setAttribute('data-loading', 'true')

  try {
    const { rows, source, generatedAt } = await loadEarthquakes({
      minMagnitude,
      sort: sortInput.value,
      search: searchInput.value,
    })

    // A slow older request must not overwrite a faster newer one.
    if (request !== inFlight) return

    const visible = applyLocalFilters(rows)

    renderStats(visible)
    renderBanner(source, generatedAt)

    countEl.textContent = visible.length
      ? `Showing ${visible.length} event${visible.length === 1 ? '' : 's'}.`
      : ''

    board.innerHTML = visible.length
      ? visible.map(renderCard).join('')
      : `<p class="empty">No events match these filters. Try lowering the magnitude.</p>`
  } catch (err) {
    // Show the problem on the page instead of leaving it blank.
    if (request !== inFlight) return
    statsEl.innerHTML = ''
    countEl.textContent = ''
    board.innerHTML = `<p class="error"><strong>Could not load the board.</strong><br />${escapeHtml(err.message)}</p>`
  } finally {
    board.removeAttribute('data-loading')
  }
}

/** Tells the visitor whether they're seeing live data or the saved file. */
function renderBanner(source, generatedAt) {
  if (source === 'supabase') {
    bannerEl.hidden = false
    bannerEl.className = 'banner banner--live'
    bannerEl.textContent = 'Live from Supabase — filtered and sorted in the database.'
    return
  }

  bannerEl.hidden = false
  bannerEl.className = 'banner banner--offline'
  bannerEl.textContent = generatedAt
    ? `Reading the local snapshot from ${timeAgo(generatedAt)} — Supabase is not configured. Add credentials to .env to query the database.`
    : 'Reading the local snapshot — Supabase is not configured.'
}

/** Waits until typing stops, so we don't query on every keystroke. */
function debounce(fn, ms) {
  let timer
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), ms)
  }
}

// Wire the controls up. The slider updates its label as you drag, but only
// reloads once you let go.
magnitudeInput.addEventListener('input', () => {
  const value = Number(magnitudeInput.value)
  magnitudeValue.textContent = value === 0 ? 'any' : `M${value.toFixed(1)}+`
})
magnitudeInput.addEventListener('change', refresh)
sortInput.addEventListener('change', refresh)
searchInput.addEventListener('input', debounce(refresh, 300))
quakesOnlyInput.addEventListener('change', refresh)
tsunamiOnlyInput.addEventListener('change', refresh)

console.log(
  isSupabaseConfigured
    ? 'Pulse: querying Supabase.'
    : 'Pulse: no Supabase credentials found, using public/snapshot.json.',
)

// Load the board once on page open.
refresh()
