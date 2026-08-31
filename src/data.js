import { createClient } from '@supabase/supabase-js'

const URL = import.meta.env.VITE_SUPABASE_URL
const ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY

/**
 * The page works in two modes.
 *
 * With credentials it reads Supabase directly — no login needed, because the
 * database only lets visitors read.
 *
 * Without them it reads public/snapshot.json, the file the fetch script writes
 * every run. That way the board still works before Supabase is set up. The
 * banner at the top always says which mode you're in.
 */
export const isSupabaseConfigured = Boolean(
  URL && ANON_KEY && !URL.includes('YOUR-PROJECT'),
)

const supabase = isSupabaseConfigured
  ? createClient(URL, ANON_KEY, { auth: { persistSession: false } })
  : null

// The sort dropdown options, and the column each one sorts by.
const SORTS = {
  recent: { column: 'occurred_at', ascending: false },
  strongest: { column: 'magnitude', ascending: false },
  deepest: { column: 'depth_km', ascending: false },
  shallowest: { column: 'depth_km', ascending: true },
}

/**
 * Load the rows for the board.
 *
 * In Supabase mode the filtering and sorting happen IN THE DATABASE — .gte()
 * and .order() become a real WHERE and ORDER BY, so only matching rows are
 * sent. Snapshot mode does the same thing in JavaScript so both modes match.
 *
 * We read earthquakes_with_weather, the view that joins both sources — that's
 * the stretch goal, done in one query.
 */
export async function loadEarthquakes({ minMagnitude = 0, sort = 'recent', search = '' } = {}) {
  const order = SORTS[sort] ?? SORTS.recent

  if (supabase) {
    let query = supabase.from('earthquakes_with_weather').select('*')

    if (minMagnitude > 0) query = query.gte('magnitude', minMagnitude)
    if (search.trim()) query = query.ilike('place', `%${search.trim()}%`)

    const { data, error } = await query
      .order(order.column, { ascending: order.ascending, nullsFirst: false })
      .limit(500)

    if (error) throw new Error(`Supabase query failed: ${error.message}`)
    return { source: 'supabase', rows: data ?? [], generatedAt: null }
  }

  // No credentials — fall back to the saved file.
  const response = await fetch(`${import.meta.env.BASE_URL}snapshot.json`)
  if (!response.ok) {
    throw new Error(
      'No Supabase credentials and no snapshot.json. Run `npm run fetch:dry` first.',
    )
  }

  const snapshot = await response.json()
  const rows = filterAndSort(snapshot.earthquakes ?? [], { minMagnitude, search, order })
  return { source: 'snapshot', rows, generatedAt: snapshot.generated_at }
}

/** Same filtering and sorting as the query above, but done in JavaScript. */
function filterAndSort(rows, { minMagnitude, search, order }) {
  const needle = search.trim().toLowerCase()

  const filtered = rows.filter((row) => {
    // Quakes with no magnitude drop out once a minimum is set — the database
    // does the same, so the two modes agree.
    if (minMagnitude > 0 && (row.magnitude === null || row.magnitude < minMagnitude)) {
      return false
    }
    if (needle && !(row.place ?? '').toLowerCase().includes(needle)) return false
    return true
  })

  return filtered.sort((a, b) => {
    const left = a[order.column]
    const right = b[order.column]
    // Empty values go to the bottom either way.
    if (left === null) return 1
    if (right === null) return -1
    const compared = left < right ? -1 : left > right ? 1 : 0
    return order.ascending ? compared : -compared
  })
}
