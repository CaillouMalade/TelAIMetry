# Publishing TelAIMetry

## One-time setup

1. Protect tags matching `v*` in a GitHub tag ruleset. Restrict creation to release maintainers and prevent unauthorized changes or deletion. The workflow requires a protected ref.
2. From the repository root, install locked dependencies with `npm ci --ignore-scripts`. In Bash run `npx tauri signer generate -w ~/.tauri/telaimetry.key`. Set a password and back up the key outside the repository. Keep the same key for future updates.
3. In repository Actions secrets set `TAURI_SIGNING_PRIVATE_KEY` to the private file contents and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to its password. Set Actions variable `TAURI_SIGNING_PUBLIC_KEY` to the .pub contents. Only the public key goes into the application. No personal GitHub token is required.
4. Confirm standard hosted runners and artifact retention fit the free allowance, with paid overages blocked. Set repository variables `TELAIMETRY_FREE_ONLY=true` and `PUBLIC_RELEASE_APPROVED=true` after reviewing the release and third-party notices. These flags record approval and cannot check billing.

## Each release

1. Set the same new stable version in package.json, package-lock.json, telaimetry/src-tauri/tauri.conf.json, Cargo.toml and the application entry of Cargo.lock. Run the README checks, review the diff and push the reviewed commit to main.
2. Example for version 0.2.0, once authorized, run `git tag v0.2.0` on that commit and `git push origin refs/tags/v0.2.0`. Use a new tag for each version. The workflow builds on Windows x64 and Apple silicon, tests the installed Mac app offline, then drafts and publishes only the expected files.
3. Verify the EXE, DMG, Mac .app.tar.gz, both .sig files and latest.json. Inspect any failed run for an unpublished draft. Manually install the first release, then test the next upgrade from it on both platforms. Local builds without a public key skip update checks.

[Tauri update signing](https://v2.tauri.app/plugin/updater/) is mandatory and free. For [Mac notarization](https://v2.tauri.app/distribute/sign/macos/), wire APPLE_CERTIFICATE, APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY, APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID into the Mac job, replace the ad hoc identity and update the signing assertions. For [Windows publisher signing](https://v2.tauri.app/distribute/sign/windows/), configure the chosen signing service and credentials or a suitable certificate with its password and thumbprint. OS signing is separate from updater signing.
