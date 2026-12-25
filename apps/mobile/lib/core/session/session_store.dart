/// Session credential vault. Implementations are thin wrappers over
/// `flutter_secure_storage`, keyed by (normalized HTTPS origin + installation)
/// — never instanceId alone.
///
/// Secrets live ONLY in the OS keychain/keystore. Non-secret metadata
/// (e.g. the installation id) may live in `shared_preferences`; it must never
/// contain bearer tokens.
library session_store;

import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// One stored credential.
class Credential {
  /// Normalized HTTPS base URL the token was issued for.
  final String origin;

  /// Opaque bearer token. Treat as secret; never log or persist in clear.
  final String bearerToken;

  /// ISO-8601 creation timestamp.
  final String createdAt;

  final List<String> grants;

  const Credential({
    required this.origin,
    required this.bearerToken,
    required this.createdAt,
    required this.grants,
  });

  Map<String, dynamic> toJson() => {
        'origin': origin,
        'bearerToken': bearerToken,
        'createdAt': createdAt,
        'grants': grants,
      };

  factory Credential.fromJson(Map<String, dynamic> m) => Credential(
        origin: m['origin'] as String? ?? '',
        bearerToken: m['bearerToken'] as String? ?? '',
        createdAt: m['createdAt'] as String? ?? '',
        grants: (m['grants'] as List<dynamic>?)?.map((e) => e.toString()).toList() ?? const [],
      );
}

/// Typed failures for the session store. Callers get these instead of
/// unhandled exceptions; the interface-compatible methods never throw on
/// missing credentials (they return `null`/`[]`/`false`).
sealed class SessionFailure {
  const SessionFailure();
}

/// The credential is simply absent — not really a failure, but typed.
final class SessionFailureMissing extends SessionFailure {
  const SessionFailureMissing([this.detail]);
  final String? detail;
}

/// flutter_secure_storage could not be reached (keychain locked, platform
/// error, missing plugin).
final class SessionFailureStorageUnavailable extends SessionFailure {
  const SessionFailureStorageUnavailable(this.detail);
  final String detail;
}

/// The origin is empty, malformed, or not an HTTPS URL.
final class SessionFailureInvalidOrigin extends SessionFailure {
  const SessionFailureInvalidOrigin(this.origin);
  final String origin;
}

/// Unexpected persistence/serialization problem.
final class SessionFailureIo extends SessionFailure {
  const SessionFailureIo(this.detail);
  final String detail;
}

/// Typed outcome: either a value or a typed failure.
sealed class SessionOutcome<T> {
  const SessionOutcome();

  bool get isOk => this is SessionOk<T>;
}

final class SessionOk<T> extends SessionOutcome<T> {
  const SessionOk(this.value);
  final T value;
}

final class SessionFail<T> extends SessionOutcome<T> {
  const SessionFail(this.failure);
  final SessionFailure failure;
}

/// Session store abstraction. Implementations MUST be backed by the OS
/// keychain/keystore; plaintext fallback is not allowed.
abstract class SessionStore {
  /// Fetch the stored credential for [origin], or null.
  Future<Credential?> load(String origin);

  /// Persist [credential], overwriting any existing entry for the origin.
  /// Call only AFTER the host has validated the key (GET bootstrap).
  Future<void> save(Credential credential);

  /// Remove the credential for [origin] (explicit disconnect / revocation).
  Future<void> remove(String origin);

  /// List origins with stored credentials.
  Future<List<String>> listOrigins();
}

/// Helpers shared by the real implementation and the README contract table.
class SessionStoreKey {
  /// Storage key for a credential, scoped by origin.
  static String keyFor(String origin) {
    final normalized = normalizeOrigin(origin);
    return 'opendesign.credential.${base64Encode(utf8.encode(normalized))}';
  }

  /// Storage key scoped by origin AND installation id (never instanceId alone).
  static String keyForScoped(String origin, String installationId) {
    final normalized = normalizeOrigin(origin);
    final id = installationId.trim().isEmpty ? 'anonymous' : installationId.trim();
    final payload = '$normalized|$id';
    return 'opendesign.credential.${base64Encode(utf8.encode(payload))}';
  }

  /// Normalize an origin to its HTTPS base URL without trailing slash.
  static String normalizeOrigin(String origin) {
    var value = origin.trim().toLowerCase();
    while (value.endsWith('/')) {
      value = value.substring(0, value.length - 1);
    }
    return value;
  }

  /// Whether [origin] is a usable HTTPS base URL (scheme + host present).
  static bool isValidHttpsOrigin(String origin) {
    final value = normalizeOrigin(origin);
    if (!value.startsWith('https://')) return false;
    final host = value.substring('https://'.length);
    return host.contains('.') || host.contains(':') || host == 'localhost';
  }
}

/// Real implementation backed by `flutter_secure_storage`. Secrets never
/// touch `shared_preferences`; the installation id (non-secret metadata) may.
///
/// NOT device-verified: this skeleton cannot run against a real keychain in CI.
/// Behavior is limited to parsing/serialization and key derivation; actual
/// OS persistence is exercised only on device.
class SecureSessionStore implements SessionStore {
  final FlutterSecureStorage _storage;
  final String _installationId;

  /// [installationId] is injectable for tests and persistence-free contexts.
  /// When omitted, a per-process id is generated (documented as non-persistent:
  /// keys become unrecoverable across app restarts for such callers).
  SecureSessionStore({
    FlutterSecureStorage? storage,
    String? installationId,
  })  : _storage = storage ?? const FlutterSecureStorage(),
        _installationId = installationId ?? _generateEphemeralId();

  /// Factory that resolves (or lazily creates) the persisted installation id
  /// via `shared_preferences` (non-secret metadata). Call this instead of the
  /// default constructor when prefs are available.
  static Future<SecureSessionStore> create({
    FlutterSecureStorage? storage,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    const key = 'opendesign.installation.id';
    var id = prefs.getString(key);
    if (id == null || id.isEmpty) {
      id = _generateId();
      await prefs.setString(key, id);
    }
    return SecureSessionStore(storage: storage, installationId: id);
  }

  static String _generateEphemeralId() => 'eph-${DateTime.now().microsecondsSinceEpoch}';
  static String _generateId() =>
      'install-${DateTime.now().microsecondsSinceEpoch}-${_randomSuffix()}';

  static String _randomSuffix() {
    // Non-crypto randomness is fine for an installation id (not a secret).
    final now = DateTime.now().microsecondsSinceEpoch;
    return now.toRadixString(16).substring(now.toRadixString(16).length - 8);
  }

  /// The installation id this store scopes keys by. Exposed for tests/diagnostics.
  String get installationId => _installationId;

  String _readInstallationRaw(String origin) =>
      SessionStoreKey.keyForScoped(SessionStoreKey.normalizeOrigin(origin), _installationId);

  /// Typed load: never throws. Missing/invalid credentials come back as
  /// `SessionFail(SessionFailureMissing())`.
  Future<SessionOutcome<Credential?>> loadResult(String origin) async {
    final normalized = SessionStoreKey.normalizeOrigin(origin);
    if (!SessionStoreKey.isValidHttpsOrigin(origin)) {
      return SessionFail(SessionFailureInvalidOrigin(origin));
    }
    try {
      final raw = await _storage.read(key: _readInstallationRaw(normalized));
      if (raw == null || raw.isEmpty) {
        return const SessionFail(SessionFailureMissing());
      }
      final decoded = jsonDecode(raw) as Map<String, dynamic>;
      final credential = Credential.fromJson(decoded);
      if (credential.bearerToken.isEmpty) {
        return const SessionFail(SessionFailureMissing());
      }
      return SessionOk(credential);
    } catch (e) {
      return SessionFail(SessionFailureStorageUnavailable(e.toString()));
    }
  }

  /// Typed save: returns a typed failure on invalid input or storage error;
  /// never throws.
  Future<SessionOutcome<void>> saveResult(Credential credential) async {
    final normalized = SessionStoreKey.normalizeOrigin(credential.origin);
    if (!SessionStoreKey.isValidHttpsOrigin(credential.origin)) {
      return SessionFail(SessionFailureInvalidOrigin(credential.origin));
    }
    if (credential.bearerToken.isEmpty) {
      return const SessionFail(SessionFailureIo('bearer token is empty'));
    }
    try {
      final payload = Credential(
        origin: normalized,
        bearerToken: credential.bearerToken,
        createdAt: credential.createdAt.isEmpty
            ? DateTime.now().toUtc().toIso8601String()
            : credential.createdAt,
        grants: credential.grants,
      );
      await _storage.write(key: _readInstallationRaw(normalized), value: jsonEncode(payload.toJson()));
      return const SessionOk(null);
    } catch (e) {
      return SessionFail(SessionFailureStorageUnavailable(e.toString()));
    }
  }

  /// Typed remove: never throws. Removal of an absent credential is Ok.
  Future<SessionOutcome<void>> removeResult(String origin) async {
    final normalized = SessionStoreKey.normalizeOrigin(origin);
    if (!SessionStoreKey.isValidHttpsOrigin(origin)) {
      return SessionFail(SessionFailureInvalidOrigin(origin));
    }
    try {
      await _storage.delete(key: _readInstallationRaw(normalized));
      return const SessionOk(null);
    } catch (e) {
      return SessionFail(SessionFailureStorageUnavailable(e.toString()));
    }
  }

  /// Typed list of origins with stored credentials (empty list on failure).
  Future<SessionOutcome<List<String>>> listOriginsResult() async {
    try {
      final keys = await _storage.readAll().then((m) => m.keys.toList());
      final prefix = 'opendesign.credential.';
      final origins = <String>[];
      for (final key in keys) {
        if (!key.startsWith(prefix)) continue;
        try {
          final payload = utf8.decode(base64Decode(key.substring(prefix.length)));
          final parts = payload.split('|');
          if (parts.length != 2) continue; // legacy keyFor format; skip
          if (parts[1] != _installationId) continue;
          if (!SessionStoreKey.isValidHttpsOrigin(parts[0])) continue;
          origins.add(parts[0]);
        } catch (_) {
          continue;
        }
      }
      origins.sort();
      return SessionOk(origins);
    } catch (e) {
      return SessionFail(SessionFailureStorageUnavailable(e.toString()));
    }
  }

  // ---- Interface (never throws; typed variants above carry failures) ----

  @override
  Future<Credential?> load(String origin) async {
    final outcome = await loadResult(origin);
    return outcome is SessionOk<Credential?> ? outcome.value : null;
  }

  @override
  Future<void> save(Credential credential) async {
    await saveResult(credential);
  }

  @override
  Future<void> remove(String origin) async {
    await removeResult(origin);
  }

  @override
  Future<List<String>> listOrigins() async {
    final outcome = await listOriginsResult();
    return outcome is SessionOk<List<String>> ? outcome.value : const [];
  }
}
