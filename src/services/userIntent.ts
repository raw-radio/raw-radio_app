/**
 * The user's last transport intent, shared between the UI hook, the headless
 * playback service and the media-key station switcher.
 *
 * Lives in its own dependency-free module on purpose: `trackPlayerService` already
 * imports `stationSwitcher` (media keys drive `switchStation`), so a
 * `stationSwitcher → trackPlayerService` import for `notifyUserPlay` would be a
 * cycle. This file imports nothing, so every side can use it.
 *
 * Why the service needs this at all: it cannot see React state, and a stream that
 * the user intentionally stopped must not be "recovered" by the background
 * recovery chain (`scheduleRecovery*` / `runRecovery` in `trackPlayerService.ts`).
 * `'silence'` blocks those paths; only an explicit play lifts it back.
 */

let intent: 'play' | 'silence' = 'play'

/** The user (or the OS on their behalf) wants audio playing. */
export function notifyUserPlay(): void {
  intent = 'play'
}

/** The user paused / stopped — nothing may start audio behind their back. */
export function notifyUserPause(): void {
  intent = 'silence'
}

/**
 * Whether the last transport intent was silence.
 *
 * Deliberately a function, not an inlined field read: the intent can flip while a
 * recovery pass is awaiting, so every check must re-read it — and TypeScript's
 * narrowing after a direct comparison would hide that.
 */
export function isUserSilenced(): boolean {
  return intent === 'silence'
}
