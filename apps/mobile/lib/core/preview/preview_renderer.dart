/// Isolated preview renderer interface.
///
/// The bearer token belongs to the native API client only. Preview assets are
/// rendered inside a nonpersistent, sandboxed surface with no app cookies, no
/// file access, no privileged bridge and no arbitrary navigation. The issued
/// URL and a `scope` must be validated before anything is loaded; the
/// `opaqueOrigin` flag is treated as a requirement to enforce, not as proof
/// of isolation. If isolation cannot be demonstrated, fall back to static
/// rendering or source.
///
/// THIS FILE IS NOT DEVICE-VERIFIED. No WebView-backed renderer is
/// implemented here — a real renderer must live in a platform-specific file
/// OUTSIDE this file and is expected to be validated on a real device.
library preview_renderer;

/// What a preview surface is allowed to display.
class PreviewSpec {
  /// Absolute or relative URL returned by `GET /api/projects/{id}/preview`.
  final String url;

  /// Scope token binding the URL to this project/revision.
  final String scope;

  /// When the URL expires; null means "no expiry bound".
  final int? expiresAtMs;

  /// Revision this spec was issued for (used by pins/comments).
  final int revision;

  /// When true, the URL must not be loaded through a shared app webview —
  /// the renderer must isolate it (dedicated opaque origin, no cookies).
  final bool opaqueOrigin;

  /// When true, the preview is a slide deck; otherwise it is HTML content.
  final bool isDeck;

  const PreviewSpec({
    required this.url,
    required this.scope,
    required this.revision,
    this.expiresAtMs,
    this.opaqueOrigin = true,
    this.isDeck = false,
  });
}

/// A typed pin/selection emitted by a controlled wrapper (not by raw
/// coordinates). The Flutter side validates scope, revision and gesture
/// before submitting a comment.
class PreviewPin {
  final String artifactId;
  final int slideIndex;
  final double x; // normalized 0..1
  final double y; // normalized 0..1
  final int revision;

  const PreviewPin({
    required this.artifactId,
    required this.slideIndex,
    required this.x,
    required this.y,
    required this.revision,
  });

  bool isValid({int? expectedRevision}) {
    final inRange = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    return inRange && (expectedRevision == null || revision == expectedRevision);
  }
}

/// Typed failures for the preview seam. Callers degrade to static/source.
sealed class PreviewFailure {
  const PreviewFailure();
}

/// URL is missing, malformed, or not absolute HTTPS (external origin).
final class PreviewUrlInvalid extends PreviewFailure {
  const PreviewUrlInvalid(this.detail);
  final String detail;
}

/// Spec is well-formed but the scope does not match the expected project/revision.
final class PreviewScopeMismatch extends PreviewFailure {
  const PreviewScopeMismatch(this.detail);
  final String detail;
}

/// Spec is expired.
final class PreviewExpired extends PreviewFailure {
  const PreviewExpired(this.detail);
  final String detail;
}

/// The renderer is not available / cannot be initialized safely.
final class PreviewRendererUnavailable extends PreviewFailure {
  const PreviewRendererUnavailable(this.detail);
  final String detail;
}

/// The URL embeds or would carry credentials — always rejected.
final class PreviewUrlUnsafe extends PreviewFailure {
  const PreviewUrlUnsafe(this.detail);
  final String detail;
}

/// Typed outcome: either a value or a typed failure.
sealed class PreviewOutcome<T> {
  const PreviewOutcome();

  bool get isOk => this is PreviewOk<T>;
}

final class PreviewOk<T> extends PreviewOutcome<T> {
  const PreviewOk(this.value);
  final T value;
}

final class PreviewFail<T> extends PreviewOutcome<T> {
  const PreviewFail(this.failure);
  final PreviewFailure failure;
}

/// Validates a [PreviewSpec] against the scope/expiry/URL rules before any
/// rendering is attempted. Never throws.
PreviewOutcome<PreviewSpec> validatePreviewSpec(
  PreviewSpec spec, {
  required String expectedScope,
  DateTime? now,
}) {
  final url = spec.url.trim();
  if (url.isEmpty) {
    return const PreviewFail(PreviewUrlInvalid('url is empty'));
  }
  final uri = Uri.tryParse(url);
  if (uri == null) {
    return const PreviewFail(PreviewUrlInvalid('url is not a valid URI'));
  }
  if (!uri.hasScheme || (uri.scheme != 'https' && uri.scheme != 'http')) {
    return const PreviewFail(PreviewUrlInvalid('url must be an absolute http(s) URL'));
  }
  if (uri.host.isEmpty) {
    return const PreviewFail(PreviewUrlInvalid('url has no host'));
  }
  if (uri.scheme != 'https') {
    // localhost is allowed for development/testing only.
    final host = uri.host.toLowerCase();
    if (host != 'localhost' && host != '127.0.0.1' && host != '::1') {
      return const PreviewFail(PreviewUrlInvalid('non-HTTPS origin is not allowed'));
    }
  }
  if (uri.userInfo.isNotEmpty || url.contains('@')) {
    return const PreviewFail(PreviewUrlUnsafe('url must not embed credentials'));
  }
  if (spec.scope.trim() != expectedScope.trim()) {
    return const PreviewFail(PreviewScopeMismatch('scope does not match expected project/revision scope'));
  }
  final expiresAt = spec.expiresAtMs;
  if (expiresAt != null) {
    final nowMs = (now ?? DateTime.now()).millisecondsSinceEpoch;
    if (expiresAt <= nowMs) {
      return const PreviewFail(PreviewExpired('URL expiry bound is in the past'));
    }
  }
  return PreviewOk(spec);
}

/// Abstract renderer. Implementations MUST NOT hand the bearer token to the
/// rendered asset; the server issues a scoped, short-lived preview URL instead.
///
/// Contract (what a real implementation MUST enforce):
///  - Validate the URL (scheme, host, expiry, scope) before load.
///  - Render in an isolated, sandboxed surface with no app cookies and no
///    privileged bridge; no arbitrary navigation (deny redirects to other
///    origins, deny file:// and data: URLs).
///  - Never load the preview through the main app's shared webview.
///  - On failure, fall back to static rendering or source text — never to a
///    bearer-token-bearing URL.
///  - [load] MUST return false (or a `PreviewFail` through `loadValidated`)
///    on any isolation failure; callers must degrade.
///
/// HTML/deck content: the spec carries `isDeck` to select the renderer.
abstract class PreviewRenderer {
  /// Load a validated URL from the server. Returns false if the surface
  /// could not be initialized safely (caller should fall back).
  Future<bool> load(PreviewSpec spec);

  /// Typed alternative to [load]. Implementations that can report isolation
  /// failures should override this; the default delegates to [load] and
  /// converts a false return into an unavailable failure.
  Future<PreviewOutcome<PreviewSpec>> loadValidated(
    PreviewSpec spec, {
    required String expectedScope,
  }) async {
    final validated = validatePreviewSpec(spec, expectedScope: expectedScope);
    if (validated is PreviewFail<PreviewSpec>) return validated;
    final value = (validated as PreviewOk<PreviewSpec>).value;
    final ok = await load(value);
    if (!ok) {
      return const PreviewFail(PreviewRendererUnavailable('renderer returned false on load'));
    }
    return PreviewOk(value);
  }

  /// Release the surface immediately. Safe to call repeatedly.
  Future<void> dispose();

  /// Resize hook — fold/pose changes must not force a re-load.
  Future<void> relayout({required double width, required double height});

  /// Optional — ask the surface for the current selected/focused pin.
  Future<PreviewPin?> currentPin();
}

/// Factory contract. Concrete implementations live in a platform-specific
/// file (e.g. an embedded sandboxed webview or a static renderer fallback)
/// and are expected to live OUTSIDE this file.
abstract class PreviewRendererFactory {
  PreviewRenderer create();
}

/// Explicitly unverified passthrough renderer. It never loads anything; it
/// exists so the feature layer compiles and degrades gracefully. It MUST NOT
/// be treated as evidence that preview rendering works on device.
class UnavailablePreviewRenderer implements PreviewRenderer {
  const UnavailablePreviewRenderer();

  @override
  Future<bool> load(PreviewSpec spec) async => false;

  @override
  Future<PreviewOutcome<PreviewSpec>> loadValidated(
    PreviewSpec spec, {
    required String expectedScope,
  }) async {
    final validated = validatePreviewSpec(spec, expectedScope: expectedScope);
    if (validated is PreviewFail<PreviewSpec>) return validated;
    return const PreviewFail(PreviewRendererUnavailable('no WebView-backed renderer is wired up yet'));
  }

  @override
  Future<void> dispose() async {}

  @override
  Future<void> relayout({required double width, required double height}) async {}

  @override
  Future<PreviewPin?> currentPin() async => null;
}
