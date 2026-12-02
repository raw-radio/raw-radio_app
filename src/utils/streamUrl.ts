/**
 * Stream-URL helpers shared by the playback service and the UI hooks.
 *
 * Deliberately dependency-free: `useAudioPlayer` imports `parseSlugFromStreamUrl`,
 * and on web that hook resolves to its `.web.ts` variant — pulling
 * `stationSwitcher.ts` in here would drag `react-native-track-player` (and its
 * shaka-player dependency) into the web bundle. Keep this module pure string
 * work with no React / RN / RNTP imports.
 */

/**
 * Absolute or same-origin URL of a station's live MP3 stream.
 *
 * `EXPO_PUBLIC_API_URL` is empty in the same-origin deployments (web export and
 * the production app), which yields `/<slug>.mp3`. Shared by the UI hook, the
 * headless playback service and the media-key switcher so all three can never
 * disagree about what "the current stream" is (they compare URLs to decide
 * whether a rebuild is needed).
 */
export function buildStreamUrl(slug: string): string {
  const base = process.env.EXPO_PUBLIC_API_URL || ''
  return `${base}/${slug}.mp3`
}

/**
 * Station slug encoded in a live-stream URL (`/<slug>.mp3`), or `null` when the
 * URL is not a station stream.
 *
 * Pure and tolerant on purpose: the slug is read back from whatever the native
 * player actually holds, so the input may be an absolute URL
 * (`https://raw-radio.ru/main.mp3`), a same-origin path (`/main.mp3`) or one
 * carrying a cache-busting query / fragment (`/main.mp3?t=1`, `/main.mp3#x`).
 * An on-demand track URL (`/api/v1/tracks/<id>/stream`) and anything that does
 * not end in `.mp3` yield `null` — it must never be mistaken for a station.
 */
export function parseSlugFromStreamUrl(url: string | null | undefined): string | null {
  if (!url) return null

  // Query and fragment never carry the slug, and a `/` inside them would break
  // the "last path segment" rule.
  const queryIndex = url.search(/[?#]/)
  const path = queryIndex === -1 ? url : url.slice(0, queryIndex)

  const lastSegment = path.slice(path.lastIndexOf('/') + 1)
  const match = /^([A-Za-z0-9_-]+)\.mp3$/i.exec(lastSegment)
  return match ? match[1] : null
}
