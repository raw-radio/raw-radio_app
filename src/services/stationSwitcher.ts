import TrackPlayer from 'react-native-track-player'
import {
  emitStationSwitch,
  readCurrentSlug,
  readStoredStations,
  writeCurrentSlug,
} from './stationEvents'
import { getArtworkUri } from '../utils/artwork'
import { buildStreamUrl, parseSlugFromStreamUrl } from '../utils/streamUrl'
import { enforceSingleQueueItem, withQueueMutation } from './playerQueue'
import { notifyUserPlay } from './userIntent'

/**
 * Station switching for the react-native-track-player playback service.
 *
 * Hardware / Bluetooth media keys arrive in the headless playback service
 * (`src/services/trackPlayerService.ts`) as `Event.RemoteNext` /
 * `Event.RemotePrevious`. There is only ever one item in the RNTP queue (a live
 * stream has no "next track"), so `skipToNext()` / `skipToPrevious()` would be
 * no-ops. This module implements the intended UX instead: cycle through the
 * persisted station list with wraparound.
 *
 * A live queue has no skip to fall back to, so a spurious `RemoteNext` is not
 * harmless here: it is a permanent station change. That is why every entry point
 * below is defensive — coalescing of duplicate deliveries, a synchronous mutex,
 * and a hard "no current station ⇒ do nothing" rule.
 */

// Fallback label so the notification / lock-screen card is never blank while the
// new station's now-playing metadata is still loading over the WebSocket.
const FALLBACK_TITLE = 'RAW Radio'

/**
 * Coalescing window for switch attempts.
 *
 * The OS does not guarantee one delivery per press: Android < 13 can deliver a
 * media-button intent twice, a Bluetooth hands-free double-tap HOOK becomes
 * `KEYCODE_MEDIA_NEXT`, and the headless service can accumulate listeners when
 * it is re-created — so a single physical press can reach `switchStation`
 * several times in a burst. Without a window each delivery would cycle one more
 * station. 1500 ms comfortably covers a burst while staying well below a
 * deliberate "next, next" tap rhythm.
 */
const MIN_SWITCH_INTERVAL_MS = 1500

export type SwitchDirection = 1 | -1

/**
 * Slug reached by moving `direction` steps from `current`, wrapping around:
 * previous on the first station → last; next on the last → first; otherwise the
 * neighbour. Returns `null` when there is nothing to switch to.
 *
 * Unknown / unset `current` deliberately yields `null` instead of an entry
 * point: the previous "start from the first station" rule turned a single
 * `next` on a lost slug into a jump to the first station (and the following
 * `next` into the second), which from the outside looks exactly like "it
 * switched by itself". `switchStation` recovers the real slug from the native
 * queue before calling this.
 *
 * Pure and side-effect free so the wraparound rule is easy to reason about.
 */
export function nextStationSlug(
  stations: { slug: string }[],
  current: string | null,
  direction: SwitchDirection,
): string | null {
  if (stations.length === 0) return null
  if (!current) return null

  const length = stations.length
  const index = stations.findIndex((s) => s.slug === current)
  // The current station is gone from the list (deleted / renamed): there is no
  // neighbour to compute, and guessing one is what produced random switches.
  if (index === -1) return null

  const target = ((index + direction) % length + length) % length
  return stations[target].slug
}

/**
 * Resolves the station we are switching FROM.
 *
 * The persisted slug is the primary source, but it can be missing (storage read
 * failure, cleared data) or stale (the station was removed from the list). The
 * native player is then the last remaining truth: the item that is actually on
 * air carries the same `/<slug>.mp3` URL this module builds, so the slug can be
 * recovered from it. Best-effort — any failure means "unknown", never a guess.
 */
async function resolveCurrentSlug(
  stations: { slug: string }[],
  stored: string | null,
): Promise<string | null> {
  if (stored && stations.some((s) => s.slug === stored)) return stored

  try {
    const active = await TrackPlayer.getActiveTrack()
    const slug = parseSlugFromStreamUrl(active?.url)
    // Falling back to a slug that is not in the list would put us back in the
    // "unknown current" case, so it is only accepted when it is a real station.
    if (slug && stations.some((s) => s.slug === slug)) return slug
  } catch {
    // Native player unavailable (not initialized / service not bound).
  }

  return null
}

// A switch is an async teardown/rebuild of the native queue; overlapping taps
// (fast double-press, duplicated media-button intents) must not interleave
// `reset()`/`add()` calls.
let switching = false
// Timestamp of the last switch ATTEMPT (not success) — see `MIN_SWITCH_INTERVAL_MS`.
let lastAttemptAt = 0

/**
 * Clears the queue so the following `add()` can only ever leave ONE item.
 *
 * `reset()` is awaited, but the rebuild must not trust it blindly: a live stream
 * ends with a clean EOF on the chunked connection, and ExoPlayer then advances
 * to the next queue item on its own. An item left behind by an interleaved or
 * partial reset is therefore not a cosmetic bug — it is how the player ends up
 * on a station nobody selected. Verify the queue and retry the reset once.
 * Best-effort: a failing probe falls through to the plain `add()` (the previous
 * behaviour) instead of breaking every switch.
 */
async function resetQueueToEmpty(): Promise<void> {
  await TrackPlayer.reset()

  let remaining: number
  try {
    remaining = (await TrackPlayer.getQueue()).length
  } catch {
    remaining = -1
  }
  if (remaining > 0) await TrackPlayer.reset()
}

/**
 * Switches to the previous/next station with wraparound and persists the new
 * selection. Safe to call from the headless JS context: it only touches
 * AsyncStorage and TrackPlayer.
 *
 * Best-effort and never throws — a failed switch must not crash the playback
 * service. Returns the new slug when a switch happened, `null` otherwise (also
 * for every suppressed call: in-flight switch, coalescing window, unknown
 * current station).
 */
export async function switchStation(direction: SwitchDirection): Promise<string | null> {
  // Both guards are claimed SYNCHRONOUSLY, before the first await: the previous
  // version set `switching` only after two awaited storage reads, so two
  // concurrent deliveries both passed the check and ran `reset()`/`add()`
  // against each other (double advance and/or a two-item queue).
  if (switching) return null
  const now = Date.now()
  if (now - lastAttemptAt < MIN_SWITCH_INTERVAL_MS) return null
  switching = true
  // Stamped on ENTRY, not on success: a burst of failures (dead network) must
  // be rate-limited just like a burst of successes, otherwise a stuck media key
  // keeps re-driving the whole queue while the stream is down.
  lastAttemptAt = now

  try {
    let stations: Awaited<ReturnType<typeof readStoredStations>>
    let storedCurrent: string | null
    try {
      stations = await readStoredStations()
      storedCurrent = await readCurrentSlug()
    } catch {
      return null
    }

    // A single station has no neighbours to cycle to.
    if (stations.length < 2) return null

    const current = await resolveCurrentSlug(stations, storedCurrent)
    // No idea which station is playing ⇒ do nothing. Guessing is exactly the
    // "jumped to another station by itself" bug.
    if (!current) return null

    const slug = nextStationSlug(stations, current, direction)
    if (!slug || slug === current) return null

    const url = buildStreamUrl(slug)

    // Past every early return, so the switch really happens — and it ends with
    // `play()`. Report it as an explicit user play BEFORE the mutation:
    // `switchStation` is driven by a hardware media key, which is a user action,
    // but the shared intent module otherwise only hears the in-app buttons and
    // the notification. Without this, a station changed after a UI pause left the
    // intent at `'silence'` while audio was flowing, and the next background drop
    // was never recovered (`scheduleRecovery*` is gated on that intent).
    notifyUserPlay()

    // The whole `reset → add → remove → play` sequence runs under the global
    // queue lock (`services/playerQueue.ts`): a background recovery rebuilding
    // the OLD url while this switch is mid-flight is how storage/UI ended up on
    // the new station and the audio on the previous one. `enforceSingleQueueItem`
    // is called under the lock and keeps OUR item (`url`).
    await withQueueMutation(async () => {
      await resetQueueToEmpty()
      await TrackPlayer.add({
        id: url,
        url,
        title: FALLBACK_TITLE,
        artist: FALLBACK_TITLE,
        artwork: getArtworkUri(),
      })
      await enforceSingleQueueItem(url)

      // Persist and announce the new station BEFORE `play()`, not after.
      //
      // Once `add()` has replaced the queue the new station IS the station on air,
      // whatever happens to the network next. Deferring the write until after a
      // sleeping `play()` was a correctness bug in exactly this app's failure
      // mode: a failed `play()` (bad connection, screen off) left the rebuilt
      // queue on station X while storage still said Y, so the following `next`
      // computed the neighbour of Y and skipped a station in between.
      // `resolveCurrentSlug` does not help there — the stored slug is valid,
      // merely stale, so it wins.
      //
      // Kept inside the lock on purpose: storage is what the next media-key press
      // reads to compute its neighbour, so it must never be observable between
      // "queue rebuilt for B" and "storage says B".
      //
      // Best-effort: storage being unavailable must not abort a switch whose
      // queue has already been replaced — audio matters more than the persisted
      // hint.
      try {
        await writeCurrentSlug(slug)
      } catch {
        // Storage unavailable — the next successful switch rewrites it.
      }
      emitStationSwitch({ slug, url })

      // The queue was just rebuilt, so re-assert the tray card before playback.
      await TrackPlayer.updateNowPlayingMetadata({
        title: FALLBACK_TITLE,
        artist: FALLBACK_TITLE,
        artwork: getArtworkUri(),
      })
      await TrackPlayer.play()
    })

    return slug
  } catch {
    // The stream may end up not playing (network etc.); the UI retry/watchdog
    // on the native side is out of scope for a headless media-key action.
    return null
  } finally {
    switching = false
  }
}
