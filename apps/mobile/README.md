# OpenDesign Mobile — Flutter skeleton

Status: **verified skeleton, iOS chrome scaffolded**. `flutter analyze` and `flutter test` are green (63 tests, see "What runs green" below). Nothing here is a shipped app yet — no compiled build, no device run, no live API call.

## Scope

This directory establishes the intended shape of the mobile client
(`apps/mobile/`): the Flutter entry point, adaptive layout logic, the v1 HTTP
client, session/credential interfaces, storage/preview interfaces, router
and theme. Nothing in `lib/features/` is implemented — the router renders
real placeholder screens and the feature layer is empty by design.

## Layout

```text
apps/mobile/
  pubspec.yaml            # flutter sdk, deps, dev_deps
  lib/
    main.dart             # entry: credential load -> bootstrap probe -> router | error state
    app/
      router.dart         # go_router shell: Home/Projects/Activity/Library/Settings + /project/:id
      theme.dart          # Material 3, ivory/near-black/terracotta/olive (approx. tokens)
      adaptive/
        workspace_layout.dart       # pure Closed/Flat/Book/Tabletop decision, no Flutter imports
    core/
      api/v1_client.dart            # dio client: bootstrap, projects, get project, run create/cancel, SSE events
      api/dto.dart                  # bootstrap/project/run DTOs with jsonFromMap
      session/session_store.dart    # interface over OS secure storage (no implementation)
      storage/draft_cache.dart      # interface over drift (no implementation)
      preview/preview_renderer.dart # abstract isolated renderer interface + pin protocol
  test/
    workspace_layout_test.dart    # flutter_test: 5 layout-decision checks
    dto_test.dart                 # flutter_test: bootstrap/project/run DTO round-trips
```

## Deliberately stubbed

- `lib/features/*` (connect, home, projects, chat, runs, files, preview,
  review, exports, library, activity, settings) — intentionally not
  scaffolded yet; the router renders placeholder screens.
- `core/session/session_store.dart` — `SessionStore` interface +
  `SecureSessionStore` (flutter_secure_storage-backed, origin +
  installation-id scoping, typed `SessionOutcome` / typed failures).
- `core/storage/draft_cache.dart` — `DraftCache` interface +
  `BoundedDraftCache` (in-memory + JSON file mirror, oldest-first
  eviction, no drift-backed implementation yet).
- `core/preview/preview_renderer.dart` — interface only; no sandboxed
  renderer (webview_flutter or static fallback) is wired.
- `main.dart` bootstrap probe — no network call yet; it awaits a configured
  base URL + credential. The skeleton exercises DTOs, not a live endpoint.
- No l10n/ARB wiring. Android chrome (`android/`) is not scaffolded yet.
  iOS chrome (`ios/`) is generated but unsigned. No signing certificate exists.

## Notable decisions

- `flutter_secure_storage` for credentials; no plaintext fallback.
- Bearer token is never attached to preview assets; preview is loaded from
  a server-issued scoped URL through the isolated renderer interface.
- Palette is an approximation (ivory/terracotta/olive) of the OpenDesign
  web tokens; not a verified hex match.
- The SSE decoder is deliberately separated from HTTP so it can be replayed
  from sanitized fixtures before a live client exists.

## What runs green

```bash
cd apps/mobile
flutter analyze   # 3 info-level deprecation notes (flutter/material.dart
                  # deprecation notices in router/theme/main) — no errors/warnings
flutter test      # 63 tests: layout + dto + session store + draft cache + preview renderer — all pass
```

Still missing:

- `flutter_test` is used for pure-logic and core-module unit tests;
  no widget/component harness (e.g. widget tests for the router/screens)
  is wired.
- Android chrome (`android/`) still not scaffolded; the iOS chrome
  (`ios/`) was generated via `flutter create --platforms=ios` and is green
  with `flutter analyze` / `flutter test`.
- No signing certificate (iOS distribution cert, provisioning profile,
  App Store Connect API key) and no device-side build verification.
- No CI workflow exists yet — `.github/workflows/mobile-ios.yml` is added
  but **unverified** (it has not been pushed or run on a macOS runner).
  No signing certificate exists anywhere in this repo. See
  `docs/testflight.md` for the runner requirements.
- No compiled build or device run.

## How to verify

Prerequisites: Flutter 3.27+ with iOS and Android targets on your machine.

```bash
cd apps/mobile
flutter pub get                 # resolves pubspec.yaml
flutter analyze                 # static check
flutter test                    # unit/DTO tests
flutter build apk              # Android smoke
flutter build ios --no-codesign # iOS smoke (needs Xcode)
```

Then before shipping:

1. Pin the Flutter/Dart SDK and add the iOS CI workflow (see
   `docs/testflight.md`); scaffold `android/` (flutter create
   `--platforms=android`) when the Android build is wanted.
2. Implement `SessionStore` (flutter_secure_storage) and wire it into
   `main.dart`.
3. Implement `DraftCache` (drift) and add `test/fixtures/` sanitized
   SSE transcripts + JSON.
4. Implement a `SseEventDecoder` (split UTF-8, multi-event chunks, comments,
   unknown events) and a real `events()` plumbing with Last-Event-ID
   checkpointing.
5. Wire the bootstrap probe in `main.dart` against the real
   `/api/v1/bootstrap`; handle 401 -> clear credential -> reconnect state.
6. Add `web` or `ios`/`android` preview renderer per the isolation rules
   (no bearer to renderer; validated scope; nonpersistent surface).
7. Build + device test on both OSes; do NOT claim App Store / Play Store
   readiness from this skeleton.

## What this skeleton does NOT claim

- No compiled build, no device run, no live API call, no end-to-end proof.
- No web-parity confirmation (see the plan for the parity backlog).
