# TelAIMetry

Compare racing laps on Windows x64 and Apple silicon Macs. Open an XRK, XRZ or Race Studio CSV, pick a reference lap from the same layout and inspect the speed, braking and time difference through a corner. Link onboard video for a synchronized view.

The **Corners** tab finds each corner from GPS and compares braking points, slowest speeds and segment times between laps. It shows how certain each difference is and why a value is missing. It is in beta: check it against the traces.

TelAIMetry is in early testing. [Logger support](docs/xrk.md) varies. Check units, track alignment and lap times against the original recording.

## Installation and privacy

Use the [Releases page](https://github.com/CaillouMalade/TelAIMetry/releases) for published installers. Windows requires WebView2. On macOS 14 or later, copy the app from the DMG into Applications. The Windows build has no publisher certificate and the Mac build is ad hoc signed without notarization. Both systems may warn or block installation.

Analysis works offline. Recordings, video and the session library stay on the computer. Optional map layers send requests for the visible area to the provider. Use Offline to avoid map requests. Street imagery uses [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Aerial imagery uses [IGN France](https://geoservices.ign.fr/bdortho) or [EOxCloudless](https://cloudless.eox.at) by EOX IT Services GmbH with modified Copernicus Sentinel data 2024. The EOX layer is for [noncommercial use](https://cloudless.eox.at/license-non-commercial).

Release builds check GitHub for a newer signed version at startup. Click **Update available** to download and verify it in the background. Save your work, then click **Restart to update**. No GitHub login is needed. Click the app name to view third-party notices.

## Development

Use Node 22, Rust 1.100.1 and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). On Windows run these commands from the repository root.

```sh
npm ci --ignore-scripts
npm run telemetry:test
npm run telemetry:ui
cargo test --locked --release --features custom-protocol --manifest-path telaimetry/src-tauri/Cargo.toml
```

The [release workflow](RELEASING.md) builds macOS on GitHub-hosted runners. Tests generate synthetic inputs. See [AGENTS.md](AGENTS.md) for working rules and [ARCHITECTURE.md](ARCHITECTURE.md) for the design. Keep personal recordings, screenshots, local paths and signing material out of Git and public issues.

Source is available for inspection. No open-source license is granted for the original application code. Third-party components retain their own licenses.
