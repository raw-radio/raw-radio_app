import { useState, useEffect, useCallback, useRef } from 'react'
import { AppState } from 'react-native'
import {
  readCurrentSlug,
  readStoredStations,
  subscribeStationSwitch,
  writeCurrentSlug,
  writeStoredStations,
} from '../services/stationEvents'
import type { SubstationInfo } from '../types'

export type { SubstationInfo }

/**
 * How stale the station list may get before a foreground return triggers a
 * refetch. Long-lived sessions drift from the server-side order
 * (`position asc, createdAt asc`), and the headless switcher cycles over the
 * *persisted* list — a stale one means "next" on the hardware media keys is not
 * "next" in the grid (and may even be an inactive/removed station).
 */
const STATIONS_REFETCH_INTERVAL_MS = 5 * 60 * 1000

/**
 * Upper bound for the station-list request. Without it a flaky connection pins
 * `inFlightRef` for the OS default (10–60 s), so no retry can start and a
 * returning foreground looks frozen. `AbortError` is handled exactly like any
 * other network failure (cached list on mount, silently ignored on refresh).
 */
const STATIONS_FETCH_TIMEOUT_MS = 8 * 1000

/**
 * Last-resort station list for a fresh install with no network and no cache.
 * Typed inline (not via a helper) to keep the shape in one obvious place.
 */
const FALLBACK_STATION: SubstationInfo = {
  id: 'main',
  name: 'Main',
  icon: 'radio',
  slug: 'main',
  color: '#2ECC71',
  isActive: true,
}

export function useSubstations() {
  const [substations, setSubstations] = useState<SubstationInfo[]>([])
  const [currentSlug, setCurrentSlug] = useState<string>('main')
  const [loading, setLoading] = useState(true)

  // Timestamp of the last successful fetch (0 = never). A ref: it must not
  // re-run any effect, and the AppState listener reads it out of render.
  const lastFetchAtRef = useRef(0)
  // Mount fetch and a foreground refetch must not overlap (two `setSubstations`
  // in flight would let the slower, older response win).
  const inFlightRef = useRef(false)
  // Latest selection, readable from `loadStations` without re-creating it (its
  // `useCallback` has no deps, so a closed-over `currentSlug` would be stale).
  const currentSlugRef = useRef<string>(currentSlug)

  /**
   * The ONLY way the selection changes (see `applySlug`): keeps the ref, the
   * state and — when asked — storage in lockstep. Storage is written only for
   * user picks and legit fallbacks; mirroring an externally persisted slug must
   * never write it back.
   */
  const applySlug = useCallback((slug: string, persist: boolean) => {
    currentSlugRef.current = slug
    setCurrentSlug(slug)
    if (persist) void writeCurrentSlug(slug)
  }, [])

  // Sync with switches initiated outside React — the playback service handles
  // hardware media keys (BT / AVRCP / headset) and emits this event.
  useEffect(() => {
    return subscribeStationSwitch((event) => {
      // Already persisted by `switchStation()`; mirroring is read-only.
      applySlug(event.slug, false)
    })
  }, [applySlug])

  /**
   * Fetches the station list and persists it for the headless switcher.
   *
   * The `mode` decides what may happen to the persisted selection:
   * - `initial` — mount. May fall back to the first station, but only when we
   *   positively know the saved slug and it is really gone from the list.
   * - `refresh` — foreground refetch. Keeps the selection as-is; the single
   *   exception is a station that really disappeared from the list.
   */
  const loadStations = useCallback(
    async (mode: 'initial' | 'refresh') => {
      if (inFlightRef.current) return
      inFlightRef.current = true
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), STATIONS_FETCH_TIMEOUT_MS)
      try {
        const res = await fetch(`${process.env.EXPO_PUBLIC_API_URL || ''}/api/v1/substations`, {
          signal: controller.signal,
        })
        const data = await res.json()
        if (!data.success) return
        const active = data.data.filter((s: SubstationInfo) => s.isActive)
        lastFetchAtRef.current = Date.now()
        setSubstations(active)
        // Persist for the headless playback service (hardware media keys) — but
        // never with an empty list: a successful-yet-empty payload must not wipe
        // the stations the switcher cycles over.
        if (active.length > 0) void writeStoredStations(active)
        if (active.length === 0) return

        if (mode === 'refresh') {
          // The one legitimate selection change outside an explicit pick: the
          // station we are on is gone from the server list (removed, renamed or
          // deactivated). Only then park on the first active one — an unknown
          // slug (`saved === null`, see `initial`) is NOT such a case.
          const current = currentSlugRef.current
          if (!active.some((s: SubstationInfo) => s.slug === current)) {
            applySlug(active[0].slug, true)
          }
          return
        }

        // `readCurrentSlug()` returns `null` both when nothing was ever stored and
        // when storage could not be read — "unknown", NOT "this station is gone".
        // Treating it as "gone" is what silently pushed listeners to the first
        // station on every cold start / activity recreation / headless service
        // restart. So: only force `active[0]` when we have a non-empty saved slug
        // that is genuinely absent from the fresh list.
        const saved = await readCurrentSlug()
        if (typeof saved !== 'string' || saved.length === 0) return
        if (active.some((s: SubstationInfo) => s.slug === saved)) return

        applySlug(active[0].slug, true)
      } catch {
        // Offline / timed out (incl. `AbortError`): keep the cached list; only
        // fall back to `main` if nothing was ever cached (fresh install with no
        // network). A failed *refresh* is ignored outright — the list is already
        // rendered and will be retried on the next foreground.
        if (mode === 'initial') {
          setSubstations((prev) => (prev.length > 0 ? prev : [{ ...FALLBACK_STATION }]))
        }
      } finally {
        clearTimeout(timeoutId)
        inFlightRef.current = false
      }
    },
    [applySlug],
  )

  useEffect(() => {
    // Sequential on purpose: the persisted selection is applied FIRST, then the
    // list is fetched. Running both reads in parallel let the later-resolving
    // `readCurrentSlug()` restore a slug that `loadStations('initial')` had just
    // replaced (deleted station) — i.e. the UI could jump back to a station that
    // is off the air. Latency is irrelevant: the state already defaults to 'main'.
    let cancelled = false
    void (async () => {
      const saved = await readCurrentSlug()
      if (cancelled) return
      if (saved) applySlug(saved, false)

      // Prime from the cached list before the network, so the station grid still
      // renders and the headless switcher has stations on an offline cold start.
      const stored = await readStoredStations()
      if (cancelled) return
      if (stored.length > 0) setSubstations((prev) => (prev.length === 0 ? stored : prev))

      await loadStations('initial')
      if (!cancelled) setLoading(false)
    })()

    return () => {
      cancelled = true
    }
  }, [applySlug, loadStations])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return
      void (async () => {
        // A switch may also happen while this hook's JS context is suspended (the
        // headless playback service). The persisted slug is the source of truth
        // for the UI, so mirror it first — never write it back here — and only
        // THEN consider a refetch, so the recovery check in `loadStations` sees
        // the freshest selection.
        const saved = await readCurrentSlug()
        if (saved) applySlug(saved, false)

        // Refresh the station list itself, throttled: a media-key tap must not
        // hammer the API. Only the list changes — the selection stays put.
        if (Date.now() - lastFetchAtRef.current >= STATIONS_REFETCH_INTERVAL_MS) {
          await loadStations('refresh')
        }
      })()
    })
    return () => subscription.remove()
  }, [applySlug, loadStations])

  /**
   * Records the *desired* station (the headless service reads it from storage).
   * The confirmed state of the air signal is `switchStation()`: it writes the
   * same key and emits `emitStationSwitch` only after the new stream is loaded.
   */
  const selectSubstation = useCallback(
    (slug: string) => {
      applySlug(slug, true)
    },
    [applySlug],
  )

  const currentSubstation = substations.find((s) => s.slug === currentSlug) || substations[0]

  return { substations, currentSlug, currentSubstation, selectSubstation, loading }
}
