# TelAIMetry architecture

How the application works and which guarantees its parts rely on. Commands and working rules are in [AGENTS.md](AGENTS.md). Release steps are in [RELEASING.md](RELEASING.md). This file describes current behavior only.

## Shape

A Tauri 2 desktop app for Windows x64 and Apple silicon. Rust owns files, storage and updates. A web worker decodes recordings. React and canvas draw the workspace.

| Part | Responsibility |
|---|---|
| `src/core/` | Parsing, lap building and interpolation. No React or Tauri imports. |
| `telaimetry/src/reader.ts` | Selects the format reader and normalizes its result. Runs in `reader.worker.ts`. |
| `telaimetry/src/logger.ts`, `sensors.ts` | NUL-padded logger files, channel identification and native sample lookup. |
| `telaimetry/src/workspace.ts` | Workspace state, native calls, undo, open, save and restore. |
| `telaimetry/src/analysis.ts` | Comparison model: roles, picks, delta, shifts, viewport, units and video clock. |
| `telaimetry/src/decoding.ts` | Runs decoding workers and keeps recently opened recordings. |
| `telaimetry/src/courses.ts` | Decides whether two recordings can be compared and measures their timing-line offset. |
| `telaimetry/src/corners.ts`, `braking.ts` | Corners, segments, braking points and their uncertainty. No React. |
| `telaimetry/src/*.tsx`, `map.ts`, `tiles.ts` | Graphs, track, video, lap lists, corner table and session library. |
| `telaimetry/src-tauri/src/files.rs` | File checks, hashes and opaque tokens. |
| `telaimetry/src-tauri/src/library.rs`, `library/catalog.rs` | SQLite sessions, recordings, edits and folders. |
| `telaimetry/src-tauri/src/media.rs`, `updates.rs` | Video ranges, optional `ffprobe`, signed updates. |

`src/core/` contains more than the desktop app calls. Search for callers before assuming that a function is live.

## Opening a recording

1. A dialog, drop, launch argument or library entry gives Rust a path.
2. `Registry` checks and hashes the file, keeps it open and returns a random token with the display name.
3. `read_recording` rereads the file, verifies its SHA-256 and returns the bytes.
4. A worker decodes them and transfers typed arrays back. A pair decodes in two workers. Recordings opened recently, up to 256 MiB in total, are reused by content hash instead. This cache lives in memory only.
5. `requireMatch` checks a proposed pair before the library or workspace changes.
6. `index_recordings` stores the file identity and a bounded summary. Samples are never stored.
7. `assign` places recordings in the My laps or Reference role, keeping existing picks by recording identity.
8. The new workspace is installed and unused tokens are released.

One operation runs at a time. A failed open keeps the previous workspace.

Limits: 96 MiB per recording, including expanded XRZ; two recordings and one video in Analysis; eight recordings per import; six visible laps; eight channels per graph.

## Clocks and data

| Value | Meaning |
|---|---|
| Logger time | Integer milliseconds in XRK packets. The logger is authoritative for lap timing. |
| Session time | Seconds from the logger origin for XRK, or on the sample clock for CSV. |
| `Lap.start` | Session time at the lap start. |
| `Lap.time` | Seconds since the lap start. |
| `Lap.distance` | Metres since the lap start, rescaled to the session anchor lap when at least two laps are valid. |
| `Lap.measuredLength` | Lap length before rescaling. |
| `Lap.values` | Channels on the lap grid. Missing values are `NaN`. |
| `SessionData.samples` | XRK channels on their own clocks, in session seconds. CSV has none. |
| `Lap.invalid` | Why a lap is excluded. Excluded laps cannot be selected. |

Canonical units are km/h, metres, seconds, degrees, percent and rpm. XRK brake pressure uses bar. CSV brake values keep the unit written in the file. Signals are keyed by `id|unit`, so channels with different source units stay separate.

## Readers

### XRK and XRZ

XRZ is a zlib-compressed XRK. `readRecording` selects one of two readers from the first tag:

- **NUL-padded (`CNF` followed by NUL):** `parseLogger`. Supports grouped CAN samples, several encodings and independent channel clocks. Requires channels, lap markers and GPS.
- **Space-padded:** `parseXrk`. Accepts a narrow float32 profile with fixed sample periods. Requires a verified speed channel, an out lap and two timed laps.

Framed records have a 12-byte header, payload and 8-byte trailer. The checksum is the payload byte sum modulo 65,536. Sample packets have no checksum. They are single (`S`), burst (`M`) or grouped (`G`).

Parser guarantees:

- Unknown or damaged framing is rejected. There is no resynchronization. Two exceptions in the NUL-padded reader add a note: a block identical to one already read is ignored, and a last record cut short by power loss is dropped unless it is a lap marker or configuration.
- A CHS period only spaces samples within a burst in the NUL-padded reader. It is not a CAN sample rate.
- Unsupported auxiliary channels in the NUL-padded reader are listed with a reason, never guessed. Steering is always excluded because its calibration is unreliable.
- Late samples are skipped and conflicting timestamps become `NaN` in the NUL-padded reader.
- Readings outside the range expected of vehicle speed, RPM, throttle or brake pressure are counted in the import notes and kept as recorded.
- If several channels could be RPM, throttle, brake or another common signal in that reader, all are kept and none becomes the default.

GPS records are 56 bytes: a 4-byte logger time and 52 bytes of UBX NAV-SOL. Positions are ECEF centimetres and velocities are ECEF cm/s. Longitude and latitude need the geodetic conversion in `xrk-gps.ts`. Bad fixes stay missing.

### CSV

`aim.ts` reads Race Studio exports. It detects delimiter and encoding, accepts decimal commas and converts known units. Beacon Markers define laps. Segment Times and then lap numbers are fallbacks. Ambiguous clocks and conflicting units fail or leave the channel out of distance calculations.

Files of 2 MiB or more can use block parsing. `csvBlocks` returns to the ordinary path for syntax or encodings it cannot split safely. Both paths must give the same result.

## Lap timing and distance

`buildTimedLaps` is shared by all readers.

- Crossings between samples are interpolated and shared by adjacent laps. They are never snapped to a sample.
- Distance is the trapezoidal integral of speed in km/h divided by 3.6. GPS positions or a recorded distance can be used when speed is unavailable.
- The NUL-padded reader may use vehicle speed, scaled to GPS speed at the edges, for distance across GPS gaps of up to 5 s when both edges agree. Native GPS traces keep the hole.
- Laps with unsafe gaps, resets or atypical lengths or times are excluded with a reason. So is the out lap, from the start of the recording to the first crossing.
- `alignSession` scales valid laps to one anchor length. It does not move the timing line or align corners.

`sample()` maps between distance and time. For integrated laps it inverts the speed integral. At a repeated distance it returns the first arrival, except at the finish.

Native lookup uses the recorded observations. It never extrapolates and limits interpolation to 1.6 times the median period, capped at 0.5 s. Stepped channels hold the previous value inside that limit.

## Comparing laps

The shared position is a fraction from 0 to 1 of each lap distance. It is not an equal number of metres.

`delta(p) = trace elapsed time(p) - baseline elapsed time(p)`

A negative delta means the trace reached that fraction sooner. The elapsed-time axis uses the baseline clock.

`requireMatch` rejects conflicting track or layout names, incompatible lengths, detours and reversed direction. The GPS check ignores where the lap starts. `lineOffset` measures that separately, and the workspace warns when the timing lines are more than 8 m apart. If either GPS path is unusable, it requires matching metadata and usable lengths.

Trace shifts, in metres or milliseconds, affect only the drawn channel. Delta, corners, map, pin and video ignore them.

## Corners and braking

The corner strip and table compare the same places on the track, so they do not depend on lap fractions or on where a timing line sits. `analyse` runs on the main thread when the visible laps, the baseline or the brake channel change.

1. `trackLine` fits the baseline lap's GPS into a line sampled every 2 m. It needs GPS on 95% of the lap. A position on the line is a station in metres.
2. `findCorners` starts a corner at a radius of 250 m and ends it above 400 m. It ignores turns under 15 degrees. The apex is where half the heading change is done.
3. `segments` gives each corner, or group less than 40 m apart, one part of the lap. Segments touch, so with a shared timing line their times add up to the lap time.
4. `lapPath` projects every visible lap onto the line. It never crosses a GPS gap over 0.5 s.
5. `measure` reads each lap's events on the sensors' own clocks.

| Result | Rule |
|---|---|
| Brakes on, off | Pressure crosses its resting level plus 2 bar, or plus 5% of the lap's range if larger, for 100 ms. The hardest application before the slowest point counts. |
| Slowing starts | Speed falls by 0.3 g for 200 ms. Used when either lap has no brake pressure, and never called braking. |
| Slowest | Lowest recorded speed between the corner's start and end. |
| Throttle | Back above 20% for 100 ms. |

Each value is a `Reading`: a number with the lowest and highest value its samples allow, or the reason it is missing. `difference` adds GPS noise, estimated from how repeatably laps cross the timing line, and 3 m between two recordings. A difference is clear only when that whole range lies on one side of zero. Otherwise the interface marks it `≈`.

These ranges come from sampling and GPS repeatability. They are not confidence intervals. Several brake pressures are never merged or guessed between: the user picks one. Peak pressure is not compared between recordings. The thresholds are starting values and have not been checked against a reference tool, hence the Beta label. Corner choices are not saved.

## Video

`video time = Lap.start + elapsed time(pin) + offset`

- The offset belongs to one recording. Video follows only while that recording holds the baseline.
- When linked, moving the pin seeks the video, and playback or seeking the video moves the pin.
- The one-frame buttons step the footage, and the pin follows when linked. The separate Sync buttons change the offset by one frame.
- A position outside the lap or clip is reported, not clamped to a false match.
- Frame rate is a user setting, initially from `ffprobe` or 30 fps. Do not assume a constant frame rate or exact seeks.
- Rust serves up to 2 MiB per range through the `onboard` protocol. It does not load the whole movie.
- Windows disables accelerated video decoding because some H.264 streams stall under D3D11.

## Storage and trust boundaries

- The renderer has tokens and display names, never paths. Rust accepts absolute local files with supported extensions. Windows network paths are refused.
- Telemetry identity uses the full SHA-256. Video uses size, modified time and a hash of its first and last 64 KiB.
- `sessions.sqlite3` holds paths, fingerprints, summaries, edits, colors, folders and saved views. It does not hold samples or video.
- Saved views are validated in Rust and capped at 128 KiB. Tables are created if absent, with no schema version.
- Availability checks touch the disk without holding the library lock. A changed timestamp alone does not make a verified recording missing.
- A damaged library row stays listed as unreadable. It hides no other row, and its edits cannot be overwritten.
- WebView storage is incognito. Lasting preferences belong in the library database.
- The CSP allows three tile hosts. Changing a provider means updating the CSP, `tiles.ts` and its attribution together.
- A new native command needs a Rust function and an entry in `generate_handler!`. Validate its input in Rust, return errors without paths and run slow file work through `blocking`.

## Platforms and releases

Windows uses WebView2 and an NSIS installer. macOS requires version 14 and Apple silicon. `offline-signing.yml` and `telaimetry-release.yml` still define GitHub-hosted macOS jobs that build and test an ad hoc signed app. They stay idle unless a push to `main` changes `offline-signing.yml`, or a version tag is pushed and the release conditions pass. [AGENTS.md](AGENTS.md) forbids using them. The npm entry points still refuse to run on any other Mac, so there is currently no supported local Mac build.

Local builds have an empty updater key, so they skip update checks. Release builds check GitHub at startup and accept only the expected signed package. Downloading and restarting are two separate user actions. The version must match in `package.json`, `package-lock.json`, `tauri.conf.json`, `Cargo.toml` and the application entry in `Cargo.lock`.
