# AGENTS.md

Working rules for this repository. The instructions of the current user take precedence, and nothing here authorizes a commit, push, tag, release or network call. System design is in [ARCHITECTURE.md](ARCHITECTURE.md). Dated findings, bug lists and patch plans do not belong here.

## Product constraints

- Analysis works offline. Recordings, video and the library stay on the computer. Do not add telemetry, uploads or remote assets.
- The existing network paths are the signed update check in release builds and the map layers the user selects. The map starts in `Offline`.
- Keep recordings, screenshots, local paths and signing material out of Git and public issues. Tests use synthetic data only.
- The workspace is deliberately compact: 13 px base font, 38 px title bar, resizable splits. It must stay usable at the 920 x 640 minimum window, in light and dark. Do not trade data density for padding or cards.
- A wrong number is worse than a missing one. Keep uncertain data blank, or exclude it with a visible reason.
- Expected sensor ranges are diagnostic. They add an import note or withhold a derived result. They never change, blank or clip a recorded sample.
- Corner results describe what differs between laps. Do not add driving advice, a cause or a percentage of confidence.

## Commands

Use Node 22, Rust 1.100.1 and the Tauri prerequisites. Run from the repository root, in this order:

```sh
npm ci --ignore-scripts
npm run telemetry:test
npm run telemetry:ui
cargo test --locked --release --features custom-protocol --manifest-path telaimetry/src-tauri/Cargo.toml
```

- `telemetry:test` runs the JS tests through `tsx`. It does not typecheck.
- `telemetry:ui` collects notices, typechecks, builds `telaimetry/dist` and generates icons. Run it before Cargo: the Tauri build reads both ignored outputs. Collecting notices needs the crate sources: on a clean machine run `cargo fetch --locked --manifest-path telaimetry/src-tauri/Cargo.toml` first.
- Typecheck only: `npx tsc -p telaimetry`
- One JS test file: `npx tsx --test telaimetry/tests/reader.test.ts`
- There is no lint, format or dev-server script.
- `checks.yml` runs the same steps on a Windows runner for pull requests and pushes to `main`. It has no secrets, uploads no artifacts and must never use a Mac runner.
- `telemetry:package` builds an installer. Routine validation does not need it.
- Never use GitHub Actions macOS runners. This overrides the hosted Mac steps in [RELEASING.md](RELEASING.md), and a release request does not lift it.
- Build for Mac only on the user's own Mac through T3, and only after the user explicitly approves that build. After verified delivery, clean up only the artifacts that build generated.
- `telaimetry/tests/hosted.mjs` currently makes the npm entry points refuse any Mac except a GitHub-hosted runner, which conflicts with the rule above. Reconcile the guard with the user before any Mac work. Do not bypass it.
- The old Mac jobs still have live triggers: pushing a change to `.github/workflows/offline-signing.yml` on `main`, or pushing a version tag. Do neither while those jobs use macOS runners.

## Where to change things

| Change | Start in | Check with |
|---|---|---|
| CSV import, lap building, distance | `src/core/aim.ts` | `reader`, `csv`, `large-csv`, `csv-scan`, `outlap` tests |
| NUL-padded XRK/XRZ | `telaimetry/src/logger.ts`, `sensors.ts` | `reader`, `channels`, `integrity`, `gapfill` tests |
| Space-padded XRK/XRZ | `src/core/xrk.ts` | `reader`, `channels` tests |
| GPS records, shared by both XRK readers | `src/core/xrk-gps.ts` | `native-gps`, `map` tests |
| Interpolation, distance alignment | `src/core/analysis.ts` | `analysis`, `reader` tests |
| Delta, trace shifts, units, video clock | `telaimetry/src/analysis.ts` | `analysis`, `channels` tests |
| Same-circuit check, timing-line offset | `telaimetry/src/courses.ts` | `courses`, `startline` tests |
| Corners, braking points, uncertainty | `telaimetry/src/corners.ts`, `braking.ts` | `corners` tests |
| Decoding queue and reopened recordings | `telaimetry/src/decoding.ts` | `decoding` tests |
| Saved view fields | `telaimetry/src/analysis.ts`, `src-tauri/src/library.rs` | `contract` test and Cargo tests, both read `tests/wire.json` |
| Files, library, video serving | `telaimetry/src-tauri/src/` | Cargo tests |

Test names refer to `telaimetry/tests/<name>.test.ts`.

## Rules that are easy to break

- Missing samples are `NaN`. Never write 0, hold the last value or bridge a gap beyond the existing limits.
- Clocks: XRK packets use milliseconds, `Lap.start` and native samples use session seconds, `Lap.time` uses seconds since the lap start. Subtract the logger origin exactly once.
- Do not replace `sample()` with linear interpolation. Integrated laps need the inverse of the speed integral, and stops repeat a distance.
- Gear and lap counters are stepped. Never interpolate them.
- `Lap.distance` is rescaled for comparison. Use `measuredLength()` for real metres.
- Delta is trace minus baseline at the same lap fraction. Negative means the trace is faster.
- Corner results match places on the track, not lap fractions. Convert between the two only through a lap's own clock.
- Trace shifts are visual. They must not move delta, corners, GPS, the pin or video sync.
- Video time = session time + offset. Moving the footage and changing the offset are different operations.
- Signals are keyed by `id|unit`. Unit choices are display conversions and never rewrite stored samples.
- Identify a recording by its library entry or file token. Lap numbers and array positions are not identities.
- Treat channel arrays as immutable after import. Adjacent laps can share a buffer, and the worker transfers each buffer once.
- `View`, `Details` and `Edits` cross into Rust structs with `deny_unknown_fields`. Change both sides together. New saved fields must be optional so existing sessions still open.
- The renderer never receives filesystem paths. Use the file tokens from the native registry.

## Validate safely

- Create inputs with `npx tsx telaimetry/tests/fixtures.ts <new-directory>`. It writes `ring.xrk`, `ring.xrz` and `export.csv`, plus `track.csv` and `track-ref.csv` with four known corners and timing lines 60 m apart. It fails if the directory exists.
- A local build normally opens the same library as the installed app. Set `TELAIMETRY_TEST_PROFILE` to a valid UUID to use a temporary profile. An invalid value is ignored without warning and the real library opens.
- `--smoke <absolute-path> <absolute-path>` loads two recordings in a fresh temporary profile, checks drawing and restore, then exits. Only exit code 0 means it passed.
- For parser or lap changes, test a valid file, a damaged file, a gap and off-grid crossings. Compare lap times, distances, warnings and exclusions before and after.
- For UI changes, check 1420 x 910 and 920 x 640, both themes, one and two recordings, and video open and closed.
- Report what you ran. Synthetic tests do not prove agreement with Race Studio, real loggers, video codecs or macOS.
