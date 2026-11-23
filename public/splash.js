/*
 * RAW Radio — splash hider.
 *
 * Lives in `public/` so it ships to `dist/splash.js`. It MUST be an external
 * file: the production CSP is `script-src 'self' 'wasm-unsafe-eval' blob:` —
 * there is no `'unsafe-inline'`, so an inline `<script>` in index.html would be
 * blocked and the splash would never go away.
 *
 * Contract with index.html:
 *   • `#rr-splash`  — the boot screen, a SIBLING of `#root` (never a wrapper);
 *   • `#root`       — React's container. This script only OBSERVES it.
 *
 * It never touches React, never removes `#root`, never re-renders anything: it
 * just watches `#root` for the first mounted child and fades the splash out.
 *
 * Triggers, in order of preference:
 *   1. MutationObserver on `#root` → first child that actually has a box
 *      (width/height > 0) means the app painted → hide.
 *   2. `window.load` → re-check (cheap belt-and-braces).
 *   3. Timers → never leave the visitor on a white screen and never let the
 *      splash pretend "everything is fine" forever:
 *        8 s  → soft hint "загрузка занимает дольше обычного";
 *        8 s  → if `#root` has children at all (box still 0×0), hide anyway;
 *        25 s → error hint + reload link (splash stays branded, no white page).
 *
 * Deliberately dependency-free and ES5-ish: it runs before any polyfill.
 */
(function () {
  'use strict';

  var SPLASH_ID = 'rr-splash';
  var ROOT_ID = 'root';
  var HIDDEN_CLASS = 'rr-splash--hidden';
  var GONE_CLASS = 'rr-splash--gone';

  var SOFT_HINT_MS = 8000;
  var ERROR_HINT_MS = 25000;
  var FADE_MS = 400; // slightly longer than the 0.32s CSS transition

  var splash = document.getElementById(SPLASH_ID);
  if (!splash) return;

  var softHint = document.getElementById('rr-splash-hint');
  var errorHint = document.getElementById('rr-splash-error');

  var observer = null;
  var softTimer = null;
  var errorTimer = null;
  var fadeTimer = null;
  var hidden = false;

  function clearTimers() {
    if (softTimer) clearTimeout(softTimer);
    if (errorTimer) clearTimeout(errorTimer);
    softTimer = null;
    errorTimer = null;
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') check();
  }

  function teardown() {
    clearTimers();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    window.removeEventListener('load', check);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  function hide() {
    if (hidden) return;
    hidden = true;
    teardown();

    splash.className = splash.className ? splash.className + ' ' + HIDDEN_CLASS : HIDDEN_CLASS;

    // After the fade, drop it out of layout entirely so it can never intercept a
    // tap or create a stacking context over the app.
    fadeTimer = setTimeout(function () {
      splash.className += ' ' + GONE_CLASS;
      // Not removed: keeping the node is harmless (display:none) and avoids any
      // chance of a late style recalculation bringing it back.
      fadeTimer = null;
    }, FADE_MS);
  }

  /** Does `#root` contain something that has actually been laid out? */
  function rootHasPaintedChild() {
    var root = document.getElementById(ROOT_ID);
    if (!root || root.children.length === 0) return false;

    var first = root.firstElementChild;
    if (!first) return false;

    var box = first.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }

  /** Does `#root` contain anything at all (even a 0×0 placeholder)? */
  function rootHasAnyChild() {
    var root = document.getElementById(ROOT_ID);
    return !!root && root.children.length > 0;
  }

  function check() {
    if (hidden) return;
    if (rootHasPaintedChild()) hide();
  }

  // 1. Primary trigger — React mounting into `#root`.
  var root = document.getElementById(ROOT_ID);
  if (root && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(check);
    // `subtree` as well: React may mount an empty wrapper first and fill it in
    // a second commit. We disconnect as soon as the splash is hidden.
    observer.observe(root, { childList: true, subtree: true });
  }

  // 2. Secondary triggers.
  window.addEventListener('load', check);
  // Mobile browsers may restore the page from the back/forward cache with the
  // app already mounted — re-check when the tab becomes visible again.
  document.addEventListener('visibilitychange', onVisibilityChange);

  // Already mounted before this script ran (cached HTML + fast bundle)?
  check();

  // 3. Timers: keep the visitor informed, then get out of the way.
  softTimer = setTimeout(function () {
    softTimer = null;
    if (hidden) return;

    // The app mounted but the wrapper still measures 0×0 (e.g. a layout quirk
    // or an error boundary rendering an empty tree): do not keep the splash on
    // top of a live app.
    if (rootHasAnyChild()) {
      hide();
      return;
    }
    if (softHint) softHint.hidden = false;
  }, SOFT_HINT_MS);

  errorTimer = setTimeout(function () {
    errorTimer = null;
    if (hidden) return;
    if (rootHasAnyChild()) {
      hide();
      return;
    }
    if (softHint) softHint.hidden = true;
    if (errorHint) errorHint.hidden = false;
  }, ERROR_HINT_MS);
})();
