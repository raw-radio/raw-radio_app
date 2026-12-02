import TrackPlayer from 'react-native-track-player'

/**
 * Single serialization point for every mutation of the react-native-track-player
 * queue.
 *
 * There are THREE independent writers in this app:
 *   1. the UI hook (`useAudioPlayer`: `tryPlay`, `playTrack`),
 *   2. the headless playback service (`trackPlayerService`: live-edge rebuilds
 *      and background recovery),
 *   3. the hardware-media-key switcher (`stationSwitcher.switchStation`).
 *
 * They all mutate the same single native queue, and a queue mutation is not one
 * call but a sequence (`reset()` → `add()` → possibly `remove()` → `play()`). Two
 * interleaved sequences do not just produce a cosmetic gap: `clear(A) < add(B) <
 * add(A)` leaves TWO items, the events then read a station that is about to be
 * replaced, and — the case that actually bit us — a background recovery can add
 * the OLD station's url back after a media-key switch has already rebuilt the
 * queue for a new one (storage/UI on station B, audio on station A).
 *
 * So: every mutation sequence runs under one module-level FIFO mutex. The lock is
 * NOT reentrant by design — a helper that already runs inside `withQueueMutation`
 * must call the plain `TrackPlayer` methods, never `withQueueMutation` again, or
 * it deadlocks against itself.
 */

/**
 * Upper bound for acquiring the mutex.
 *
 * A queue mutation is a handful of native calls, normally well under a second.
 * Ten seconds means "the previous holder is stuck", and waiting longer would just
 * freeze the caller (and, for the recovery path, hold up every later attempt).
 * On timeout the caller's promise rejects with an ordinary `Error` — the mutation
 * is NOT performed.
 */
const DEFAULT_QUEUE_TIMEOUT_MS = 10000

/**
 * Consecutive timeouts after which the FIFO chain is considered wedged (a dead
 * native bridge: the holder's `fn` never settles, so `tail` never resolves and
 * every later mutation would just time out for the rest of the session). See the
 * breaker in `withQueueMutation`.
 */
const MAX_CONSECUTIVE_TIMEOUTS = 3

/** Tail of the FIFO chain. Always settles (never rejects) so one failure cannot poison it. */
let tail: Promise<void> = Promise.resolve()

/** Consecutive timeouts; reset on every granted slot. */
let consecutiveTimeouts = 0

/**
 * Runs `fn` while holding the queue lock.
 *
 * FIFO: callers are served strictly in call order, so an older mutation can never
 * overtake a newer one. `fn`'s own rejection is propagated to its caller (and the
 * lock is released either way); waiting longer than `timeoutMs` rejects without
 * running `fn` at all.
 *
 * Must never be called from inside `fn` itself — see the non-reentrancy note
 * above.
 */
export function withQueueMutation<T>(
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS
  const previous = tail

  // Our slot: resolved by whoever holds the lock right before us, or by the
  // timeout branch below (so a late acquisition can never wedge the chain).
  let releaseSlot: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    releaseSlot = resolve
  })
  tail = previous.then(
    () => held,
    () => held,
  )

  return new Promise<T>((resolve, reject) => {
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      // The slot may still be granted later — release it immediately so the
      // queue behind us keeps moving.
      void previous.then(releaseSlot, releaseSlot)

      // Breaker for a dead native bridge: if `fn` never settles, `tail` never
      // resolves and EVERY later caller just times out forever (the app would
      // stay silent for the rest of the session). After three consecutive
      // timeouts the chain is assumed wedged and rebuilt from scratch — the
      // abandoned holder can still release its (now orphaned) slot, which simply
      // resolves a promise nobody waits on any more.
      consecutiveTimeouts += 1
      if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
        consecutiveTimeouts = 0
        tail = Promise.resolve()
        console.warn(
          '[playerQueue] queue lock stuck for ' +
            `${MAX_CONSECUTIVE_TIMEOUTS} mutations in a row — resetting the tail`,
        )
      }

      reject(new Error(`[playerQueue] queue mutation timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    previous.then(
      () => {
        if (settled) return
        clearTimeout(timer)
        // A granted slot means the chain is healthy again.
        consecutiveTimeouts = 0
        // `fn` is invoked from a microtask so a synchronous throw is handled the
        // same way as a rejected promise.
        void Promise.resolve()
          .then(fn)
          .then(
            (value) => {
              settled = true
              releaseSlot()
              resolve(value)
            },
            (error: unknown) => {
              settled = true
              releaseSlot()
              reject(error)
            },
          )
      },
      (error: unknown) => {
        // `tail` never rejects; kept for safety so a future change cannot make a
        // queued caller hang forever.
        if (settled) return
        clearTimeout(timer)
        settled = true
        releaseSlot()
        reject(error)
      },
    )
  })
}

/**
 * Invariant: the live queue holds exactly ONE item.
 *
 * MUST be called while holding the queue lock (it is a mutation) — it does not
 * take the lock itself, precisely so `withQueueMutation` can wrap the whole
 * `reset → add → remove → play` sequence without a reentrant deadlock.
 *
 * A second item appears only from a racing rebuild or a partial reset, and
 * ExoPlayer then advances to it on the next clean EOF — i.e. the stream silently
 * switches to something nobody selected.
 *
 * Which item survives matters: an older implementation always kept index 0, so in
 * the race queue `[B, A]` (A is the one we just added and are about to play) it
 * deleted our own item and `play()` started B. `targetUrl` (the stream we are
 * loading) wins; otherwise the ACTIVE item is kept, and only if that is unknown
 * do we fall back to the last one.
 *
 * Best-effort: probing/removal failures never abort the enclosing mutation.
 */
export async function enforceSingleQueueItem(targetUrl?: string): Promise<void> {
  try {
    const [queue, activeIndex] = await Promise.all([
      TrackPlayer.getQueue(),
      TrackPlayer.getActiveTrackIndex(),
    ])
    if (queue.length <= 1) return

    let keep = -1
    if (targetUrl) keep = queue.findIndex((track) => track.url === targetUrl)
    if (keep < 0) keep = activeIndex ?? queue.length - 1
    if (keep < 0 || keep >= queue.length) keep = queue.length - 1

    const removeIndexes = queue.map((_, index) => index).filter((index) => index !== keep)
    if (removeIndexes.length > 0) await TrackPlayer.remove(removeIndexes)
  } catch {
    // Player unavailable (not initialized / service not bound) — the next
    // mutation re-checks.
  }
}
