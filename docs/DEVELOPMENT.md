# Developing the Android app

How to open `android/` in Android Studio and build it from the IDE, and why the generated
project needs a small machine-local preparation step first.

- Releasing (signing, secrets, tags) → [`RELEASING.md`](./RELEASING.md)
- Everything below is **local development only**. CI never uses any of it.

---

## 0. TL;DR

```bash
cd app

# one-time / after every `expo prebuild --clean`
scripts/prepare-android-studio.sh            # regenerates android/ + applies local settings
scripts/prepare-android-studio.sh --verify   # optional: prove Gradle can configure the project

# open the IDE (this is the supported way — see §4)
scripts/open-android-studio.sh           # then just wait for "Gradle sync"
```

Run from Android Studio: pick the `app` configuration, target `arm64-v8a` (see §5).

---

## 1. Prerequisites

| Tool | Version | Notes |
| ---- | ------- | ----- |
| Node.js | 22 (CI uses 22) | `node` **must** be reachable from the Gradle daemon — see §4 |
| JDK for Gradle | **17** (preferred, same as CI) or 21 | *Not* 24/25 — see §3. `brew install --cask temurin@17` |
| Android Studio | any recent build | its **bundled** JDK (25 on current builds) is fine as the *launcher*, see §3 |
| Android SDK | API 36 platform + `ndk;27.1.12297006` + `cmake;3.22.1` | Studio → SDK Manager; the NDK/CMake pins match Expo SDK 57 / RN 0.86 |

`prepare-android-studio.sh` auto-detects all of these at runtime — nothing is hard-coded and
nothing machine-specific is ever written into a tracked file.

---

## 2. `android/` is generated, not source

`android/` is in `.gitignore` and is rebuilt from `app.json` on demand:

```bash
npx expo prebuild --platform android --clean
```

Consequences:

- Never hand-edit anything under `android/` — the next `prebuild --clean` deletes it.
- A fresh `android/` has **no** `local.properties`, **no** `.idea/`, and **no**
  `gradle/gradle-daemon-jvm.properties`. Those are re-created by
  `scripts/prepare-android-studio.sh` (and, for `local.properties`, by Studio on first sync).
- The generated Gradle scripts shell out to the literal command `node`. That is hard-coded in
  the compiled expo/React Native Gradle plugins, so it cannot be redirected by a Gradle
  property — it has to be on the daemon's `PATH` (§4).

---

## 3. Which JDK Gradle runs on (the important part)

### Symptom

```
Execution failed for task ':react-native-worklets:configureCMakeDebug[x86]'.
> java.lang.IllegalStateException: WARNING: A restricted method in java.lang.System has been called
    at com.android.build.gradle.tasks.GeneratePrefabPackagesKt$reportErrors$1$1.invoke(GeneratePrefabPackages.kt:304)
```

### Cause

JDK 24+ prints `WARNING: A restricted method in java.lang.System has been called` whenever a
restricted (native-access) method is called. AGP's `GeneratePrefabPackages` writes its CMake
configure log to a file and then turns **every line of that log into a build error**
(`FilesKt.forEachLine` → `reportErrors`), so a purely informational JVM warning aborts the
task. Android Studio bundles JBR **25**, so a default Studio sync dies here.

This is *not* an ABI problem: the same failure happens for `arm64-v8a`, `x86` and `x86_64`.
The emulator-only ABIs are simply where people usually notice it, because Studio configures
all four while `expo run:android` narrows them down.

### Fix

Pin the **Gradle daemon** to JDK 17/21 through Gradle's daemon JVM criteria file,
`android/gradle/gradle-daemon-jvm.properties`:

```properties
toolchainVersion=17
```

Notes:

- The daemon JVM criteria **take precedence over `org.gradle.java.home`** — setting that
  property in `gradle.properties`, `~/.gradle/gradle.properties`, or Studio's "Gradle JDK"
  field does *not* avoid the failure. The criteria file is the only reliable lever.
- The criteria file is written by `scripts/prepare-android-studio.sh`, so it is machine-local
  and never committed. It is regenerated with `android/`.
- Because the *daemon* is pinned, Studio's own "Gradle JDK" setting only picks the launcher and
  can be left on the embedded JDK (25). Verified: launcher JDK 25 + daemon JDK 17 builds fine.
- `prepare-android-studio.sh` also writes
  `org.gradle.java.installations.paths` (every 17/21 JDK it finds) and
  `org.gradle.java.installations.auto-download=false`, so Gradle uses a JDK that actually
  exists locally instead of trying to download one.
- Why 17 and not 21? CI builds with Temurin **17** (`.github/workflows/release.yml` →
  `JAVA_VERSION: '17'`). Matching it means a local build exercises the same toolchain as the
  release build. 21 also works and is used automatically as a fallback. Pass
  `--jdk-major=21` to prefer it.

---

## 4. Launching Android Studio so Gradle can find `node`

The generated Gradle scripts run `node`:

| Where | Call |
| ----- | ---- |
| `android/settings.gradle` | `commandLine("node", "--print", "require.resolve(…)")` |
| `android/app/build.gradle` | `["node", "-e", "require('expo/scripts/resolveAppEntry')", …].execute(…)` |
| `ExpoAutolinkingPlugin` / `ExpoAutolinkingSettingsPlugin` (Kotlin, compiled) | `spec.commandLine("node", "--no-warnings", …)` |
| `@react-native/gradle-plugin` | `nodeExecutableAndArgs` defaults to `node` |

Only the React Native one is configurable (and only for bundling), so the practical rule is:
**`node` must be on the `PATH` that the Gradle daemon inherits**, which is the environment of
the process that started Android Studio.

Launched from the **Dock / Finder / Spotlight**, macOS hands an app launchd's minimal
`PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) where `node` never lives, and sync fails with:

```
Cannot run program "node" (in directory "…/android"): error=2, No such file or directory
```

### Supported way: launch Studio through the wrapper

```bash
scripts/open-android-studio.sh          # opens <repo>/android
scripts/open-android-studio.sh <dir>    # opens any other project dir
```

It resolves `node`, prepends its directory to `PATH`, and then runs Studio's own launcher
binary **directly**. That last part matters: `open -a "Android Studio"` does *not* forward the
calling shell's environment, so `open` cannot be used for this. The IDE is detached with
`nohup`, so closing the terminal does not kill it.

### Dock/Finder launches (opt-in)

If you want the Dock icon to work too, install a tiny login agent that adds the `node`
directory to the **GUI** PATH:

```bash
scripts/prepare-android-studio.sh --install-gui-path    # writes ~/Library/LaunchAgents/ru.rawradio.gradle-path.plist
scripts/prepare-android-studio.sh --uninstall-gui-path  # removes it again
```

It runs `launchctl setenv PATH …` at login, applies immediately for new processes (quit and
relaunch Studio), and is fully reversible. It is opt-in because it changes the environment of
*all* GUI applications, not just the IDE.

---

## 5. ABI caveat

`reactNativeArchitectures` decides which ABIs Gradle builds:

- Studio, on a fresh `prebuild`, configures **all four** (`armeabi-v7a,arm64-v8a,x86,x86_64`).
  That is slow and produces a ~226 MB debug APK.
- `expo run:android` narrows it to the host ABI (`-PreactNativeArchitectures=arm64-v8a`).
- `prepare-android-studio.sh` writes the host ABI into `gradle.properties` so IDE builds behave
  like the CLI ones: `arm64-v8a` on Apple Silicon, `x86_64` on Intel.

**Caveat:** "Run" installs the APK for the ABIs that were built. A single-ABI build will not
install on a device/emulator with a different ABI. On Apple Silicon the emulator is
`arm64-v8a`, so the default is correct; if you use an x86_64 emulator (or want one APK that
covers old 32-bit ARM devices), override it:

```bash
scripts/prepare-android-studio.sh --abis=arm64-v8a,x86_64   # or:
scripts/prepare-android-studio.sh --abis=all                # all four, slowest
RAW_RADIO_ANDROID_ABIS=x86_64 scripts/prepare-android-studio.sh
```

The release build is unaffected: CI passes `-PreactNativeArchitectures=armeabi-v7a,arm64-v8a`
explicitly (see [`RELEASING.md`](./RELEASING.md) §6).

---

## 6. What `prepare-android-studio.sh` changes

Only inside the git-ignored `android/` directory (plus `~/Library/LaunchAgents` with
`--install-gui-path`):

| File | What is written | Why |
| ---- | --------------- | --- |
| `android/gradle/gradle-daemon-jvm.properties` | `toolchainVersion=<17\|21>` | §3 — the actual fix |
| `android/gradle.properties` | managed block: `org.gradle.java.installations.paths`, `…auto-download=false`, `org.gradle.jvmargs`, `reactNativeArchitectures` | local JDK discovery, faster IDE builds |
| `android/local.properties` | `sdk.dir=<detected SDK>` | prebuild does not create it |
| `~/Library/LaunchAgents/ru.rawradio.gradle-path.plist` | only with `--install-gui-path` | §4, Dock launches |

The `gradle.properties` block is delimited by `# >>> RAW Radio local dev overrides >>>` /
`# <<< RAW Radio local dev overrides <<<` and is **replaced**, not appended, so re-running the
script is idempotent. Nothing is ever written outside those paths, and no detected path is
hard-coded anywhere in the repository.

### Flags

| Flag | Effect |
| ---- | ------ |
| `--skip-prebuild` | re-apply local settings without regenerating `android/` |
| `--verify` | afterwards run `./gradlew --version` and `./gradlew :app:tasks` (the same configuration work a Studio sync does) |
| `--abis=<list>` / `--abis=all` | override the ABI list (§5) |
| `--jdk-major=17\|21` | prefer the other supported JDK |
| `--install-gui-path` / `--uninstall-gui-path` | GUI PATH agent (§4) |
| `--help` | usage |

---

## 7. Verifying a local setup

```bash
# regenerate + apply + prove Gradle can configure the project
scripts/prepare-android-studio.sh --verify

# debug build (what Studio's "Run" does)
cd android && ./gradlew :app:assembleDebug
# → android/app/build/outputs/apk/debug/app-debug.apk

# release build signed with your local keystore — see RELEASING.md §5
```

`./gradlew :app:tasks` is a good non-interactive stand-in for a Studio sync: it configures every
module, which is exactly the phase that used to fail.

---

## 8. Troubleshooting

| Symptom | Cause / fix |
| ------- | ----------- |
| `IllegalStateException: WARNING: A restricted method in java.lang.System has been called` | the Gradle daemon is on JDK 24/25. Re-run `scripts/prepare-android-studio.sh`; confirm with `cd android && ./gradlew --version` that "Daemon JVM" says 17/21 |
| `Cannot run program "node"` | Studio was launched without `node` on `PATH` — use `scripts/open-android-studio.sh` or `--install-gui-path` (§4) |
| `No JDK 17 or 21 found` | install one (`brew install --cask temurin@17`) and re-run the script |
| `Unable to download toolchain matching the requirements` | something rewrote `gradle/gradle-daemon-jvm.properties` without the local JDK paths — re-run the script |
| Studio asks for the Android SDK location | `ANDROID_HOME` is unset and the SDK is not in a standard location; re-run the script with `ANDROID_HOME` exported |
| `local.properties` / `.idea/` disappeared | expected — `prebuild --clean` wiped `android/`; re-run the script |
| Sync works but "Run" builds all four ABIs | an old `gradle.properties` survived; re-run the script (§5) |
| Everything fails after switching branches | `android/` is generated: `scripts/prepare-android-studio.sh` (it runs `prebuild --clean` for you) |

---

## 9. Web export (`raw-radio.ru`)

The site is a **static Expo web export** (`web.output: "single"`, Metro). The export directory
`dist/` is shipped by the monorepo's `infra/deploy-web-static.sh` — nothing here deploys anything.

### Build

```bash
npm run build:web      # = clean:web + export + inject-preload
npm run verify:web     # = bash scripts/verify-web-export.sh dist
```

`npm run build:web` expands to:

```bash
node -e "require('node:fs').rmSync('dist',{recursive:true,force:true})"
EXPO_PUBLIC_API_URL= EXPO_PUBLIC_WS_URL= expo export --platform web --clear
node scripts/inject-preload.mjs
```

Three things in that pipeline are load-bearing — **do not drop them**:

1. **`rm -rf dist` + `--clear`.** Without them Metro reuses its cache and silently ignores the
   changed `EXPO_PUBLIC_*` values, so a build meant to be same-origin can ship the absolute
   `https://raw-radio.ru` URLs baked into the previous bundle. `scripts/verify-web-export.sh`
   is the assertion that catches it (CI runs it; it must stay green).
2. **Empty `EXPO_PUBLIC_API_URL` / `EXPO_PUBLIC_WS_URL`.** Empty ⇒ the app falls back to relative
   URLs and works on any hostname. Never bake the production domain in.
3. **`node scripts/inject-preload.mjs`.** The entry bundle is
   `/_expo/static/js/web/entry-<contenthash>.js`; the hash changes every build, so the
   `<link rel="preload" as="script">` hint cannot live in the template. The script reads the
   finished `dist/index.html`, injects the hint before `</head>`, drops stale hints from an older
   hash, and fails loudly if it cannot find the entry bundle. It is idempotent.
   (`crossorigin` is deliberately **omitted** — the injected `<script>` has no `crossorigin`, so a
   preload with it would use a different credentials mode and download the bundle twice.)

### `public/index.html` — the boot splash

`app/public/index.html` is the export template (`public/` = `EXPO_PUBLIC_FOLDER`). Expo takes it and
substitutes `%WEB_TITLE%`, then injects the favicon `<link>` and the entry `<script … defer>` into it.
With `output: "single"` the current export emits **no** `.css` files at all — the styles ship inside
the JS bundle, so there is no bundle-CSS `<link>` today (Expo would add one if a build ever emitted
CSS). `app/+html.tsx` is **ignored** with `output: "single"` — do not use it.

The template carries a branded boot screen (`#rr-splash`) so a cold visit paints RAW Radio instead
of a white page while the bundle downloads. Rules that must hold:

- `#rr-splash` is a **sibling** of `#root`, never a wrapper — `#root` stays empty until React mounts,
  and the splash never touches React's container.
- The **`expo-reset`** `<style>` block (full-height `html`/`body`, `overflow: hidden`, `#root` flex)
  must stay — without it the RN layout collapses.
- The hider is the external **`public/splash.js`** (`/splash.js`). Inline `<script>` is impossible:
  production CSP is `script-src 'self' 'wasm-unsafe-eval' blob:` — no `'unsafe-inline'`.
  Inline `<style>` is fine (`style-src 'self' 'unsafe-inline'`).
- No external images (`img-src 'self' data:`) — the logo mark is inline SVG (DOM, not a request).
- `splash.js` hides the splash on the first **painted** child of `#root` (MutationObserver, plus
  `load` / `visibilitychange` re-checks), and has two timers: 8 s → soft hint, 25 s → error hint
  with a reload link. The splash is never left hanging and never leaves the visitor on a white page.
  At **8 s** (and again at 25 s) a `#root` that *has* children whose box is still 0×0 is treated as
  "the app is there, it just measures wrong" and the splash is hidden **forcibly** — that is the
  property that guarantees the splash can never end up eating a live app. The page behind it is
  `#0d0d0d` (set in `expo-reset`), so even that path cannot flash white.
  `prefers-reduced-motion` disables the equalizer animation and the fade.
- The two CI scripts touch **different files**, so their relative order is irrelevant:
  `verify-web-export.sh` only scans the Metro bundles (`_expo/**/*.js`) and
  `inject-preload.mjs` only rewrites `index.html`. What *does* matter is
  **Inject → Verify boot shell**: the boot-shell assertions in
  `.github/workflows/web-export.yml` require **exactly one** script preload, which only exists after
  the injector ran. Locally, always build through `npm run build:web` (clean → export → inject); a
  bare `expo export` leaves `dist/index.html` without the preload hints.

### What the export must contain

`scripts/verify-web-export.sh` checks the bundles + `sw.js` / `robots.txt` / `copyright.html`.
`scripts/inject-preload.mjs` warns if `expo-reset`, `#root` or `/splash.js` went missing. CI
(`.github/workflows/web-export.yml`) runs both before uploading the artifact.

### Icon fonts — deep imports are load-bearing (fixed)

`@expo/vector-icons` has a barrel entry (`@expo/vector-icons` → `build/IconsLazy.js`) that
statically `require`s all **15** icon families (19 `.ttf` files —
`FontAwesome5`/`FontAwesome6` ship three weights each), so importing anything through it drags every
family's `.ttf` into `dist/assets`. Measured before the fix: **19 fonts, ~3.9 MB**, of which ~3.5 MB
was never requested by the browser — pure deploy / CI-artifact weight (only `Ionicons.ttf` is
actually fetched at runtime).

**Fixed:** all call sites use the deep path

```ts
import Ionicons from '@expo/vector-icons/Ionicons'
```

in 13 files. Result: **19 → 1 `.ttf`**, `dist` **6.8 → 2.8 MB**. `scripts/inject-preload.mjs`
relies on this too — it preloads `Ionicons.<hash>.ttf` and warns (not fails) if it finds zero or
more than one such file.

⚠️ **Do not reintroduce barrel imports.** A single `import { Ionicons } from '@expo/vector-icons'`
(or `from '@expo/vector-icons/build/Icons'`) silently brings back ~3.5 MB of unused fonts — no
build error, no warning, only a bigger artifact and a missing/ambiguous font preload.

