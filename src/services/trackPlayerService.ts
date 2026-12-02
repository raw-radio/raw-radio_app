import { AppState, type NativeEventSubscription } from 'react-native'
import TrackPlayer, { Event, State } from 'react-native-track-player'
import { switchStation } from './stationSwitcher'
import { enforceSingleQueueItem, withQueueMutation } from './playerQueue'
import { readCurrentSlug } from './stationEvents'
import { isUserSilenced, notifyUserPause, notifyUserPlay } from './userIntent'
import { parseSlugFromStreamUrl } from '../utils/streamUrl'
import { getArtworkUri } from '../utils/artwork'

// Re-exported for the UI hook (it reports its transport actions here). The state
// itself lives in `services/userIntent.ts` — a dependency-free module — because
// `stationSwitcher` needs `notifyUserPlay` too and importing it from this file
// would create a `stationSwitcher ↔ trackPlayerService` cycle.
export { notifyUserPause, notifyUserPlay }

// Fallback label so the notification / lock-screen card is never blank while
// the new station's now-playing metadata is still loading over the WebSocket.
const FALLBACK_TITLE = 'RAW Radio'

/**
 * On-demand tracks stream from the API at `${API_BASE}/api/v1/tracks/{id}/stream`
 * (`getTrackStreamUrl`); live stations stream at `.../{slug}.mp3`
 * (`stationSwitcher` → `utils/streamUrl.buildStreamUrl`). The two have opposite
 * resume semantics, so
 * the headless service — which has no React state to consult — tells them apart
 * by URL. Matching the path keeps this correct for both the relative
 * (`EXPO_PUBLIC_API_URL` empty) and absolute deployments.
 */
function isOnDemandTrackUrl(url: string | undefined | null): boolean {
  return !!url && /\/api\/v1\/tracks\/[^/]+\/stream/.test(url)
}

// --- Background live-stream recovery ---------------------------------------
//
// Up to this point every recovery path lived in the React hook
// (`useAudioPlayer`): the stall watchdog is foreground-only by design, and the
// hook's backoff reconnects run off React state. With the screen off / the app
// backgrounded that machinery is throttled or asleep, so a live stream that
// died (chunked connection dropped, proxy read timeout, mobile radio handover)
// stayed dead until the user came back.
//
// The headless service is not affected by that: it owns two native signals that
// both mean "the live stream is gone":
//   - `Event.PlaybackError` — ExoPlayer gave up (HTTP/decoder/socket error);
//   - `Event.PlaybackQueueEnded` — the chunked stream ended *cleanly* (a proxy
//     read timeout looks like a normal EOF, not like an error).
//
// INVARIANT — "foreground → hook, background → service":
//   While the app is in the foreground the React hook owns recovery (its backoff
//   chain, its watchdog, its UI states) and this module does NOT schedule a
//   rebuild, see `isForeground()`. With the screen off the hook's timers are
//   throttled, so the service takes over. Exactly one of the two drives a
//   rebuild: two concurrent `reset/add/play` sequences interleave into a
//   two-item queue (`clear(A) < add(B) < add(A)`), and ExoPlayer then advances to
//   the second item on EOF — i.e. it ends up on a station nobody selected.
//
//   The handoff is explicit (N3): a failure that arrives while the app is still
//   active arms a one-shot `AppState` listener (`armForegroundHandoff`) that
//   schedules the recovery the moment the app leaves the foreground. Without it a
//   drop occurring in the last foreground second fell into the gap — this module
//   skipped it, the hook's retry timer was cleared on the way to the background —
//   and nothing recovered until the user came back.
//
//   Queue mutations are serialized globally (`withQueueMutation` in
//   `services/playerQueue.ts`), which is what makes this split safe against the
//   hook AND against `switchStation`.
//
// Both signals are answered by rebuilding the SAME url (one-item queue, live
// edge). The station is never changed here — picking a different one is the
// user's decision (`RemoteNext`/`Previous`) plus `switchStation`'s business.
//
// Anti-storm: consecutive attempts are spaced by an exponential delay with
// jitter and capped. Without the cap a dead network (airplane mode) would
// produce an endless 2/4/8/…s retry loop in the background forever, burning
// radio + CPU for a stream nobody can hear. After the cap the service goes
// quiet until the stream proves itself (see `HEALTHY_PLAYING_MS`).
const RECOVERY_BASE_DELAY_MS = 2000
const RECOVERY_MAX_DELAY_MS = 30000
const MAX_RECOVERY_ATTEMPTS = 6

/**
 * How long the stream must stay in `Playing` before the failure history counts
 * as stale.
 *
 * A plain `State.Playing` is NOT proof of life: ExoPlayer reaches it 1–3 s after
 * `play()`, long before the connection has proven itself, so resetting the
 * budget on every Playing turned a "plays 3 s → EOF" flap into an endless loop
 * that never reached `MAX_RECOVERY_ATTEMPTS` (every iteration looked like the
 * first one). A quarter-minute of uninterrupted playback is the smallest signal
 * that the network is actually back.
 */
const HEALTHY_PLAYING_MS = 25000

// Consecutive recovery attempts (the backoff exponent).
let recoveryAttempts = 0
// Pending retry, if any. At most one may exist at a time.
let recoveryTimer: ReturnType<typeof setTimeout> | null = null
// One-in-flight guard: while a rebuild is running, further error/queue-ended
// events for the stream it is replacing are ignored instead of stacking a
// second `reset()`/`add()`/`play()` on top of it.
let recoveryInFlight = false
// Cap reached — no further attempts until the stream proves healthy again.
let recoveryExhausted = false
// Bumped by every user-visible state transition (pause / stop / permanent duck).
// A `runRecovery` pass that started before the bump must not touch the player
// any more: it may already be past its last check, and re-`play()`ing here is
// exactly the "audio comes back after the user paused" bug.
let recoveryGeneration = 0
// `Playing` watchdog for `HEALTHY_PLAYING_MS` — see the constant's comment.
let healthyTimer: ReturnType<typeof setTimeout> | null = null
// Last url this module successfully rebuilt. Recovery reads the queue first, but
// a `reset()` whose `add()` failed leaves the queue EMPTY, and without this the
// whole chain would decide "nothing to recover" and die on a stream it was one
// call away from restoring.
let lastStreamUrl: string | null = null
// One-shot `AppState` handoff listener (see the INVARIANT note above): armed when
// a failure arrives in the foreground, fired when the app leaves it.
let handoffSubscription: NativeEventSubscription | null = null

/** True while the app is in the foreground — i.e. while the hook owns recovery. */
function isForeground(): boolean {
  return AppState.currentState === 'active'
}

function disarmForegroundHandoff(): void {
  if (handoffSubscription !== null) {
    handoffSubscription.remove()
    handoffSubscription = null
  }
}

/**
 * Foreground failure: the hook owns this one, but it must not fall through the
 * gap when the app is backgrounded before the hook could retry (the hook clears
 * its own retry timer on the way out). Arm a one-shot listener instead of
 * silently returning; the budget is not spent here.
 */
function armForegroundHandoff(): void {
  // Re-arming replaces the previous listener: two live ones would both schedule
  // the recovery (and neither would ever be removed if one is lost track of).
  disarmForegroundHandoff()
  handoffSubscription = AppState.addEventListener('change', (nextState) => {
    // Strictly `background`: iOS passes through `inactive` (control centre, app
    // switcher preview) on the way out, and treating that as a handoff would run
    // a background recovery while the app is still on screen. Foreground means
    // exactly `active` (see `isForeground`).
    if (nextState !== 'background') return
    disarmForegroundHandoff()
    scheduleRecovery()
  })
}

function cancelRecoveryTimer(): void {
  if (recoveryTimer !== null) {
    clearTimeout(recoveryTimer)
    recoveryTimer = null
  }
}

function cancelHealthyTimer(): void {
  if (healthyTimer !== null) {
    clearTimeout(healthyTimer)
    healthyTimer = null
  }
}

/**
 * Drops every pending automatic action and invalidates a rebuild that is already
 * in flight (`recoveryGeneration`).
 *
 * Called whenever the user takes over the transport — pause, stop, permanent
 * duck — because a retry armed by a previous failure must never resurrect the
 * stream the user just silenced, and an in-flight rebuild passes several awaits
 * before it touches the player.
 *
 * It also records WHY the generation moved, through the shared `userIntent`
 * module: a rebuild that is already past its last check must know whether it
 * should undo its own `play()` (the user asked for silence) or leave it alone.
 */
function invalidateRecovery(intent: 'play' | 'silence'): void {
  cancelRecoveryTimer()
  cancelHealthyTimer()
  disarmForegroundHandoff()
  recoveryGeneration += 1
  if (intent === 'silence') notifyUserPause()
  else notifyUserPlay()
}

/** A fresh failure budget (explicit user play, or proven-healthy playback). */
function resetRecoveryBudget(): void {
  recoveryAttempts = 0
  recoveryExhausted = false
  // A stale handoff listener would fire a pointless `scheduleRecovery()` on the
  // next lock-screen, long after whatever failure armed it was recovered.
  disarmForegroundHandoff()
}

/**
 * The unlocked body of a live-edge rebuild: MUST run inside `withQueueMutation`
 * (it performs `reset`/`add`/`remove`/`play`, see `services/playerQueue.ts`).
 *
 * `reset()` → `add()` → `play()`: the decoder reconnects and rejoins the live
 * stream instead of resuming ExoPlayer's buffered (now stale) position. It is
 * the same operation `tryPlay(url, 'reconnect')` in the hook performs; the
 * 1–3s gap is the accepted trade-off.
 */
async function applyStreamRebuild(
  url: string,
  meta?: { title?: string; artist?: string },
): Promise<void> {
  // Remembered BEFORE the rebuild: if `add()` fails the queue is empty and the
  // url would otherwise be lost.
  lastStreamUrl = url
  await TrackPlayer.reset()
  await TrackPlayer.add({
    id: url,
    url,
    title: meta?.title || FALLBACK_TITLE,
    artist: meta?.artist || FALLBACK_TITLE,
    artwork: getArtworkUri(),
  })
  // Invariant before starting audio: a live queue holds ONE item, and it must be
  // the one we just added (`targetUrl`) — see `enforceSingleQueueItem`.
  await enforceSingleQueueItem(url)
  await TrackPlayer.play()
}

/**
 * Rebuilds the single-item queue for `url` at the live edge, under the global
 * queue lock.
 *
 * Returns `false` when the rebuild failed (usually: still no network, or the
 * lock timed out), so the caller can schedule the next attempt instead of waiting
 * for another native event that may never come.
 */
async function rebuildCurrentStream(
  url: string,
  meta?: { title?: string; artist?: string },
): Promise<boolean> {
  try {
    await withQueueMutation(() => applyStreamRebuild(url, meta))
    return true
  } catch {
    return false
  }
}

/**
 * Reads what the native queue actually holds. Returns `undefined` when there is
 * nothing to read (empty queue, no active track, no url) — the caller decides
 * whether `lastStreamUrl` is a usable fallback.
 */
async function readActiveStream(): Promise<
  { url: string; title?: string; artist?: string } | undefined
> {
  try {
    const active = await TrackPlayer.getActiveTrack()
    const url = active?.url
    if (!url) return undefined
    return { url, title: active?.title ?? undefined, artist: active?.artist ?? undefined }
  } catch {
    return undefined
  }
}

/**
 * Whether something is already driving the player. Used as an idempotency guard
 * right before a background rebuild: by the time this timer fires the hook may
 * have already rebuilt the stream (`Loading`/`Buffering`/`Playing`), or the OS
 * may have resumed it.
 *
 * `Paused` is busy ON PURPOSE: a paused player means the user paused (or a duck
 * is in progress), and a rebuild would start audio behind their back.
 * `Stopped` is deliberately NOT busy — it is the transient state inside
 * `TrackPlayer.reset()`; treating it as busy would make recovery skip its own
 * rebuild whenever it happens to observe that window.
 */
async function isPlayerBusy(): Promise<boolean> {
  try {
    const { state } = await TrackPlayer.getPlaybackState()
    return (
      state === State.Playing ||
      state === State.Buffering ||
      state === State.Loading ||
      state === State.Paused
    )
  } catch {
    return false
  }
}

/**
 * Arms the next background recovery attempt, if the budget allows.
 *
 * While the app is in the foreground the hook owns recovery, so instead of
 * silently returning this arms the handoff listener (N3) — the failure must not
 * fall through the gap if the app is backgrounded a moment later.
 *
 * No-op while another attempt is pending or in flight, and after the cap.
 * Deliberately delayed even for the first attempt: an immediate rebuild on every
 * error would turn a flapping connection into a `reset/add/play` loop.
 */
function scheduleRecovery(): void {
  // QA blocker: a `Stop` from the shade followed by a late `PlaybackError` /
  // `PlaybackQueueEnded` (same drop, delivered a moment later) must NOT bring the
  // stream back. `TrackPlayer.stop()` does not clear the queue, so the url is
  // still there, `isPlayerBusy()` is false (`Stopped` is deliberately not busy —
  // it is also the transient state inside `reset()`), and the recovery timer would
  // happily rebuild and `play()` it. Intent is the only reliable witness: only an
  // explicit user play lifts it (see `notifyUserPlay` / `resumeFromLiveEdge`).
  // Checked before anything else, so the budget is not spent and no timer — and,
  // in the foreground, no handoff listener — is armed for a silenced session.
  if (isUserSilenced()) return

  if (isForeground()) {
    armForegroundHandoff()
    return
  }
  if (recoveryTimer !== null || recoveryInFlight || recoveryExhausted) return
  if (recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
    recoveryExhausted = true
    return
  }

  const base = Math.min(RECOVERY_BASE_DELAY_MS * 2 ** recoveryAttempts, RECOVERY_MAX_DELAY_MS)
  // ±20% jitter: several clients on one network recover in lockstep otherwise
  // (and so do the app's own instances after a shared outage). The jitter may
  // push a "capped" delay up to 1.2 × RECOVERY_MAX_DELAY_MS — intentional.
  const delay = Math.round(base * (0.8 + Math.random() * 0.4))
  recoveryAttempts += 1
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null
    void runRecovery()
  }, delay)
}

/**
 * `scheduleRecovery` for a native failure event, with the on-demand guard (N8).
 *
 * A finished / failed on-demand TRACK must not spend the radio recovery budget:
 * its playback is finite by nature, the hook owns that case (`stopTrack` on
 * `Ended`, an explicit user retry on error), and a background rebuild there would
 * fight the user's queue. Only live streams are recoverable here.
 */
async function scheduleRecoveryForStreamEvent(): Promise<void> {
  // Same intent guard as `scheduleRecovery` (see the QA scenario there): a late
  // event from a stream the user already stopped must die here, before any read.
  if (isUserSilenced()) return

  if (isForeground()) {
    armForegroundHandoff()
    return
  }

  const active = await readActiveStream()
  // Empty queue: nothing to classify — `lastStreamUrl` (radio) is what recovery
  // would rebuild, so let the normal path decide.
  if (active && isOnDemandTrackUrl(active.url)) return

  scheduleRecovery()
}

/**
 * One recovery attempt: same url, same station. Best-effort by design — nothing
 * here may throw into the playback service.
 */
async function runRecovery(): Promise<void> {
  // QA blocker (see `scheduleRecovery`): a stopped session must never be revived.
  // Checked BEFORE `recoveryInFlight` and before any `await`, because the timer
  // may already be in flight when the user hits Stop in the shade — the
  // generation guard alone only covers actions that landed before this pass
  // started, and `Stopped` is not "busy".
  if (isUserSilenced()) return

  // Foreground: the hook's own chain is the single owner (see the module note).
  // Arm the handoff as well: this attempt was scheduled while the app was in the
  // background, and it must not be lost if the app is backgrounded again before
  // the hook manages to recover.
  if (isForeground()) {
    armForegroundHandoff()
    return
  }
  if (recoveryInFlight || recoveryExhausted) return

  // Snapshot the generation: a pause/stop/permanent duck that lands while this
  // pass is awaiting must abort it, wherever it is.
  const generation = recoveryGeneration
  recoveryInFlight = true

  // Only a genuine rebuild failure keeps the backoff going: an empty queue with
  // no known url, an on-demand track or a player somebody else is already
  // driving are "nothing to do", not "retry later".
  let rebuildFailed = false
  let rebuilt = false
  try {
    const active = await readActiveStream()
    if (generation !== recoveryGeneration) return

    // The queue is the source of truth; `lastStreamUrl` covers the
    // `reset()`-succeeded-`add()`-failed window where it is empty.
    const url = active?.url ?? lastStreamUrl
    if (url && !isOnDemandTrackUrl(url)) {
      if (!(await isPlayerBusy())) {
        if (generation !== recoveryGeneration) return

        // The rebuild runs under the global queue lock, and the target is
        // re-verified INSIDE it (N1): a media-key `switchStation` that grabbed
        // the lock first must win. Without this re-check the sequence
        // "recovery read old url → switch rebuilt to a new station → recovery
        // adds the old url back" left storage/UI on the new station and audio on
        // the old one.
        //
        // Three outcomes on purpose: "skipped" (somebody else owns the stream now
        // — must NOT be retried, or we would rebuild a perfectly healthy stream
        // someone just selected) is distinct from "failed" (still offline).
        const expectedUrl = url
        const outcome = await withQueueMutation(
          async (): Promise<'rebuilt' | 'skipped' | 'failed'> => {
            if (generation !== recoveryGeneration) return 'skipped'

            const current = await readActiveStream()
            const currentUrl = current?.url ?? lastStreamUrl
            if (currentUrl && currentUrl !== expectedUrl) return 'skipped'

            // Storage is the second witness (the native queue may be empty after
            // a failed `add`, and its url then says nothing about the selection).
            // `switchStation` writes it before `play()`, inside this same lock.
            const storedSlug = await readCurrentSlug()
            const expectedSlug = parseSlugFromStreamUrl(expectedUrl)
            if (storedSlug && expectedSlug && storedSlug !== expectedSlug) return 'skipped'

            if (generation !== recoveryGeneration) return 'skipped'

            try {
              await applyStreamRebuild(expectedUrl, current ?? active ?? undefined)
              return 'rebuilt'
            } catch {
              return 'failed'
            }
          },
        )
        rebuilt = outcome === 'rebuilt'
        rebuildFailed = outcome === 'failed'
      }
    }
  } catch {
    rebuildFailed = true
  } finally {
    recoveryInFlight = false
  }

  // Post-check: the user may have taken over while the rebuild was running (a UI
  // pause, a Stop/notification stop, a permanent duck). Its `play()` then lands
  // AFTER that action, so the only way to honour the intent is to undo it here.
  // Keyed on the intent itself rather than on `recoveryGeneration`: a UI pause
  // does not bump the generation (it lives in the hook), and a rebuild that was
  // already past its checks must still not leave audio playing.
  if (rebuilt && isUserSilenced()) {
    try {
      await TrackPlayer.pause()
    } catch {
      // Best-effort — nothing else to do if the player is gone.
    }
    return
  }

  // The rebuild itself failed (still offline): keep the backoff going on our own
  // clock, because a failed reset/add may not produce another native event — and
  // only if the user has not taken over in the meantime.
  if (rebuildFailed && generation === recoveryGeneration) scheduleRecovery()
}

/**
 * Resumes the current queue item with the semantics its type requires.
 *
 * Live radio: a plain `TrackPlayer.play()` resumes from ExoPlayer's buffered
 * position, which after a pause sits behind the live edge — audio then drifts
 * away from the now-playing metadata (delivered live over the WebSocket). That
 * desync is exactly what this fixes. Rebuild the single-item queue
 * (`reset()` → `add()` → `play()`) so the decoder reconnects at the live edge;
 * the 1–3s gap on resume is the accepted trade-off.
 *
 * On-demand tracks: keep normal resume — continue from the stored position.
 *
 * Best-effort by design: never throws, so a failed resume can never take the
 * playback service down.
 */
async function resumeFromLiveEdge(): Promise<void> {
  const active = await readActiveStream()
  // `lastStreamUrl` fallback: after a `reset()` whose `add()` failed the queue is
  // empty, and this is the only remaining memory of what was on air.
  const url = active?.url ?? lastStreamUrl

  if (url && !isOnDemandTrackUrl(url)) {
    if (await rebuildCurrentStream(url, active)) {
      // An explicit play supersedes any pending background retry, and gives the
      // session a fresh failure budget (a user action is not a storm).
      invalidateRecovery('play')
      resetRecoveryBudget()
      return
    }
    // Rebuild failed — fall through to the plain resume below as a last resort
    // (e.g. no network for the fresh connection).
  }

  try {
    // Same lock as every other mutation: `play()` must not land in the middle of
    // somebody else's `reset/add` sequence.
    await withQueueMutation(() => TrackPlayer.play())
  } catch {
    // Best-effort — an empty/failed queue must not crash the service.
  }
}

/**
 * Headless playback service: reacts to the OS media controls (notification /
 * lock-screen / Bluetooth) and — since it is the only JS that keeps running with
 * the screen off — to the stream dying (`PlaybackError` / `PlaybackQueueEnded`).
 * Runs without React, so it owns no hook state.
 *
 * Play/Pause/Stop drive the transport directly. Previous/Next do NOT use
 * `skipToNext()` / `skipToPrevious()`: the queue always holds a single live
 * stream, so those are no-ops. They cycle stations instead (with wraparound) via
 * `switchStation`, which persists the new selection and notifies the UI.
 *
 * Every promise is awaited and caught — an unhandled rejection here would be a
 * crash / silent failure in the playback service.
 */
export async function playbackService() {
  TrackPlayer.addEventListener(Event.RemotePause, () => {
    // A retry armed after a failure must not resurrect the stream the user just
    // paused (nor an in-flight rebuild that is still awaiting).
    invalidateRecovery('silence')
    void TrackPlayer.pause().catch(() => {})
  })

  TrackPlayer.addEventListener(Event.RemotePlay, () => {
    // An explicit play — headset / notification — is the only thing that lifts a
    // "user asked for silence" intent, and it must do so even if the rebuild below
    // fails (otherwise later background failures would never be recovered).
    notifyUserPlay()
    // Live-edge reload for radio; a normal resume for an on-demand track.
    void resumeFromLiveEdge()
  })

  TrackPlayer.addEventListener(Event.RemoteStop, () => {
    invalidateRecovery('silence')
    void TrackPlayer.stop().catch(() => {})
  })

  // Cyclic station switching: first ← → last, last → → first.
  TrackPlayer.addEventListener(Event.RemoteNext, () => {
    void switchStation(1).catch(() => {})
  })

  TrackPlayer.addEventListener(Event.RemotePrevious, () => {
    void switchStation(-1).catch(() => {})
  })

  TrackPlayer.addEventListener(Event.RemoteDuck, async (event) => {
    try {
      // ORDER MATTERS (N0): the native side (`BaseAudioPlayer.kt:530-552`) maps
      // `AUDIOFOCUS_LOSS` to `isPermanent = true` AND `isPaused = true`. Checking
      // `paused` first therefore swallowed every permanent loss into the transient
      // branch: no `stop()`, no `invalidateRecovery('silence')`, and an in-flight
      // recovery could bring the stream back while the focus is gone for good.
      if (event.permanent) {
        invalidateRecovery('silence')
        await TrackPlayer.stop()
        return
      }

      if (event.paused) {
        // Transient focus loss (call, assistant, another app): only pending
        // retries are dropped — a rebuild restarting the stream mid-interruption
        // would fight the pause the OS just applied.
        cancelRecoveryTimer()
        await TrackPlayer.pause()
        return
      }

      // Duck release. `AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK` already arrives with
      // `paused = false` when the interruption STARTS, so this branch must not be
      // read as "duck is over": only a live-edge reload is skipped unless the
      // player really is paused (i.e. our own `pause()` above ran and the OS is
      // now handing the focus back). Anything else is someone ducking, and the
      // service must keep playing at reduced volume.
      const { state } = await TrackPlayer.getPlaybackState()
      if (state !== State.Paused) return
      // The user had explicitly paused (or stopped) before the interruption:
      // releasing the focus must not silently start radio again.
      if (isUserSilenced()) return

      // End of a transient duck / interruption: same live-edge semantics as a
      // notification resume — radio must rejoin the live edge, a track resumes
      // from its position.
      await resumeFromLiveEdge()
    } catch {
      // Best-effort — a failed duck transition must not take the service down.
    }
  })

  // Failure budget is cleared ONLY by sustained playback (see
  // `HEALTHY_PLAYING_MS`): `Playing` alone arrives before the connection has
  // proven itself, and resetting on it re-opened the endless flap loop.
  TrackPlayer.addEventListener(Event.PlaybackState, (event) => {
    if (event.state === State.Playing) {
      if (healthyTimer === null) {
        healthyTimer = setTimeout(() => {
          healthyTimer = null
          // Audio has been flowing long enough: the failure history is stale and
          // a pending retry (armed by an older error) is now pointless — and so is
          // a foreground handoff listener armed for a failure that no longer
          // exists (it would otherwise fire on the next lock-screen).
          cancelRecoveryTimer()
          resetRecoveryBudget()
        }, HEALTHY_PLAYING_MS)
      }
    } else {
      cancelHealthyTimer()
    }
  })

  // The stream died. Both events mean the same thing for live radio and are
  // answered by re-connecting the SAME url — never a station change.
  //
  // `scheduleRecoveryForStreamEvent` (not `scheduleRecovery` directly) is what
  // keeps a finished on-demand TRACK from spending the radio recovery budget and
  // arms the foreground→background handoff.
  TrackPlayer.addEventListener(Event.PlaybackError, () => {
    void scheduleRecoveryForStreamEvent()
  })

  TrackPlayer.addEventListener(Event.PlaybackQueueEnded, () => {
    void scheduleRecoveryForStreamEvent()
  })
}
