// Unit tests for the preview renderer seam.
//
// Scope: validatePreviewSpec() rules (URL scheme/host/credentials/scope/
// expiry), PreviewPin validity, and the UnavailablePreviewRenderer passthrough
// contract. No WebView, no renderer is wired up in flutter_test — the renderer
// is deliberately NOT device-verified, so nothing here pretends otherwise.
import 'package:flutter_test/flutter_test.dart';

import '../lib/core/preview/preview_renderer.dart';

PreviewSpec makeSpec({
  String url = 'https://preview.example.com/assets/preview.html',
  String scope = 'scope-1',
  int revision = 1,
  int? expiresAtMs,
  bool opaqueOrigin = true,
  bool isDeck = false,
}) =>
    PreviewSpec(
      url: url,
      scope: scope,
      revision: revision,
      expiresAtMs: expiresAtMs,
      opaqueOrigin: opaqueOrigin,
      isDeck: isDeck,
    );

void main() {
  group('validatePreviewSpec — URL rules', () {
    test('rejects empty URL', () {
      final out = validatePreviewSpec(makeSpec(url: '  '), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewUrlInvalid>());
    });

    test('rejects an unparseable URL', () {
      final out = validatePreviewSpec(makeSpec(url: 'ht tp://bad host with spaces'), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewUrlInvalid>());
    });

    test('rejects a scheme that is not http(s)', () {
      final out = validatePreviewSpec(makeSpec(url: 'ftp://example.com/file'), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewUrlInvalid>());
    });

    test('rejects http non-localhost origin', () {
      final out = validatePreviewSpec(makeSpec(url: 'http://example.com/file'), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewUrlInvalid>());
    });

    test('allows http localhost for development', () {
      final out = validatePreviewSpec(makeSpec(url: 'http://localhost:8080/preview.html'), expectedScope: 'scope-1');
      expect(out, isA<PreviewOk<PreviewSpec>>());
    });

    test('accepts a valid HTTPS URL', () {
      final out = validatePreviewSpec(makeSpec(), expectedScope: 'scope-1');
      expect(out, isA<PreviewOk<PreviewSpec>>());
      expect((out as PreviewOk<PreviewSpec>).value.url, 'https://preview.example.com/assets/preview.html');
    });

    test('rejects URLs embedding credentials', () {
      final out = validatePreviewSpec(makeSpec(url: 'https://user:secret@example.com/file'), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewUrlUnsafe>());
    });

    test('rejects URLs containing @ with credentials', () {
      final out = validatePreviewSpec(makeSpec(url: 'https://example.com/@evil/file'), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewUrlUnsafe>());
    });
  });

  group('validatePreviewSpec — scope and expiry', () {
    test('rejects scope mismatch', () {
      final out = validatePreviewSpec(makeSpec(scope: 'scope-a'), expectedScope: 'scope-b');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewScopeMismatch>());
    });

    test('scope match is trim-tolerant', () {
      final out = validatePreviewSpec(makeSpec(scope: '  scope-1  '), expectedScope: 'scope-1');
      expect(out, isA<PreviewOk<PreviewSpec>>());
    });

    test('rejects expired spec', () {
      final now = DateTime.fromMillisecondsSinceEpoch(1700000000000);
      final out = validatePreviewSpec(
        makeSpec(expiresAtMs: now.millisecondsSinceEpoch - 1),
        expectedScope: 'scope-1',
        now: now,
      );
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewExpired>());
    });

    test('accepts spec expiring in the future', () {
      final now = DateTime.fromMillisecondsSinceEpoch(1700000000000);
      final out = validatePreviewSpec(
        makeSpec(expiresAtMs: now.millisecondsSinceEpoch + 60000),
        expectedScope: 'scope-1',
        now: now,
      );
      expect(out, isA<PreviewOk<PreviewSpec>>());
    });

    test('null expiry means no bound', () {
      final out = validatePreviewSpec(makeSpec(expiresAtMs: null), expectedScope: 'scope-1');
      expect(out, isA<PreviewOk<PreviewSpec>>());
    });
  });

  group('PreviewPin.isValid', () {
    test('accepts centered pin with matching revision', () {
      const pin = PreviewPin(artifactId: 'a1', slideIndex: 0, x: 0.5, y: 0.5, revision: 3);
      expect(pin.isValid(expectedRevision: 3), isTrue);
    });

    test('rejects pin out of range', () {
      const pin = PreviewPin(artifactId: 'a1', slideIndex: 0, x: 1.5, y: 0.5, revision: 3);
      expect(pin.isValid(), isFalse);
    });

    test('rejects pin with mismatched revision', () {
      const pin = PreviewPin(artifactId: 'a1', slideIndex: 0, x: 0.5, y: 0.5, revision: 3);
      expect(pin.isValid(expectedRevision: 4), isFalse);
    });

    test('accepts boundary coordinates', () {
      const pin = PreviewPin(artifactId: 'a1', slideIndex: 0, x: 0, y: 1, revision: 3);
      expect(pin.isValid(), isTrue);
    });
  });

  group('UnavailablePreviewRenderer', () {
    const renderer = UnavailablePreviewRenderer();

    test('load always returns false', () async {
      expect(await renderer.load(makeSpec()), isFalse);
    });

    test('loadValidated returns PreviewRendererUnavailable for a valid spec', () async {
      final out = await renderer.loadValidated(makeSpec(), expectedScope: 'scope-1');
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewRendererUnavailable>());
    });

    test('loadValidated propagates validation failures without loading', () async {
      final out = await renderer.loadValidated(
        makeSpec(scope: 'other-scope'),
        expectedScope: 'scope-1',
      );
      expect(out, isA<PreviewFail<PreviewSpec>>());
      expect((out as PreviewFail<PreviewSpec>).failure, isA<PreviewScopeMismatch>());
    });

    test('currentPin returns null, dispose/relayout are no-ops', () async {
      expect(await renderer.currentPin(), isNull);
      await renderer.dispose();
      await renderer.relayout(width: 100, height: 100);
    });
  });
}
