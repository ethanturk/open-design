# TestFlight build — what the macOS runner must do

Status: **skeleton / untested**. This document describes what a macOS GitHub
Actions runner should do for this app; the build/upload has NOT been verified
and no signing certificate exists in this repo (see "Signing" below). No CI
workflow yet exists — a separate effort is adding the workflow itself.

App: `apps/mobile` (Flutter, package `open_design_mobile`, org
`com.ethanturk.opendesign`, target `Runner`).

## Runner requirements

- `macos-latest` GitHub-hosted runner — sufficient for modern Xcode + flutter.
- Xcode version: the major version that ships with a current `macos-latest`
  runner (check the runner image's `sw_vers` / Xcode dropdown; do not hardcode).
  Flutter 3.50.x requires Xcode 15+.
- `flutter` available on PATH (the `actions/setup-flutter` step installs it).
- `flutter pub get` must succeed; `flutter test` must pass **before** any
  build step. Do not build when tests are red.
- `dart analyze` (or `flutter analyze`) must pass with no errors.

## Build & export

```bash
flutter pub get
flutter analyze
flutter test
flutter build ios --release --no-codesign   # unsigned export, for CI gating only
```

With codesigning on a real machine or with secrets provisioned:

```bash
flutter build ios --release
```

Then export the IPA with `xcodebuild -exportArchive` (see Upload).

## Signing — the gap

This repo does **not** contain a signing certificate, private key, or
provisioning profile. The runner must obtain one. Approaches:

1. **Manual**: add the distribution certificate to the runner's Keychain
   (`security` import), create the App Store provisioning profile, and use
   `flutter build ios --release` with an `exportOptions.plist` supplied
   locally.
2. **CI secrets**: store a `.p12` certificate + `.p8` API key in the CI
   secret store and import them before the build.

Expected secret names the workflow must read from the environment (do NOT
invent values):

| Secret                   | Purpose                                        |
|--------------------------|------------------------------------------------|
| `APPLE_API_KEY_ID`       | App Store Connect API key id                  |
| `APPLE_API_KEY_P8`       | Contents of the `.p8` private key              |
| `APPLE_TEAM_ID`          | Apple Developer team id                       |
| `APPLE_ISSUER_ID`        | App Store Connect API issuer id (for notarytool) |
| `IOS_SIGNING_CERTIFICATE_P12` | Base64 `.p12` (Approach 2)           |
| `IOS_SIGNING_CERTIFICATE_PASSWORD` | `.p12` password                    |

The CI job must refuse to proceed (non-zero exit, clear message) when these
are absent — it must not silently attempt an unsigned TestFlight upload.

## Upload — two realistic paths

**Deprecated**: `xcrun altool` (Apple has deprecated it; do not use it for
new pipelines).

**Recommended**: `xcodebuild -exportArchive` + `xcrun notarytool`
(modern Apple-supported path), or `fastlane pilot` if a Fastfile is added.

- Path A — `xcodebuild -exportArchive` + `xcrun notarytool`:
  - `xcodebuild -exportArchive -archivePath <archive> -exportOptionsPlist <plist> -exportPath <out-dir>`
  - Submit with `xcrun notarytool submit <ipa> --apple-id <id> --team-id <team> --password <app-specific-password> --wait`
  - No public Fastfile needed; driven by CLI + `API_KEY_ID`/`API_KEY_P8`/`ISSUER_ID` secrets.
- Path B — `fastlane pilot`:
  - Requires a `Fastfile` with explicit lanes and a provisioning profile +
    App Store Connect API key (`APP_STORE_CONNECT_API_KEY` secret with
    `key_id`, `issuer_id`, `p8` contents).
  - Not scaffolded here because no Fastfile/secrets exist yet.

**Recommendation**: Path A — no extra state, works from a single runner,
requires only the API-key secrets above. Path B is fine once a Fastfile is
adopted.

## Do NOT claim

- This document describes the plan; no CI workflow has been run.
- The TestFlight build has **not** been verified.
- No signing cert is in this repo, so nothing in `ios/` has been built.
