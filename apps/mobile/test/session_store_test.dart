// Unit tests for the session store seam.
//
// Scope: key derivation/normalization, credential (de)serialization, the
// SessionOutcome type contract, and typed-failure semantics of SecureSessionStore.
//
// LIMIT (documented): `flutter_secure_storage` is a platform plugin that does
// not initialize inside `flutter test` (MissingPluginException). We do NOT
// invent an in-memory fake for it — that would test a non-production path.
// Instead this file tests everything that is credential-agnostic and pure:
// SessionStoreKey semantics, Credential JSON round-trip, SessionOutcome usage,
// and the typed-failure paths of SecureSessionStore (which catch plugin
// errors and surface them as SessionFailureStorageUnavailable / Missing).
// Actual OS-keychain persistence is only exercised on device.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';

import '../lib/core/session/session_store.dart';

void main() {
  group('SessionStoreKey.normalizeOrigin', () {
    test('lowercases and strips trailing slashes', () {
      expect(SessionStoreKey.normalizeOrigin('HTTPS://Example.COM///'), 'https://example.com');
      expect(SessionStoreKey.normalizeOrigin('https://example.com/path/'), 'https://example.com/path');
    });
  });

  group('SessionStoreKey.isValidHttpsOrigin', () {
    test('accepts HTTPS origins with host', () {
      expect(SessionStoreKey.isValidHttpsOrigin('https://api.example.com'), isTrue);
      expect(SessionStoreKey.isValidHttpsOrigin('https://localhost'), isTrue);
      expect(SessionStoreKey.isValidHttpsOrigin('https://1.2.3.4'), isTrue);
    });

    test('rejects non-HTTPS or empty origins', () {
      expect(SessionStoreKey.isValidHttpsOrigin('http://example.com'), isFalse);
      expect(SessionStoreKey.isValidHttpsOrigin(''), isFalse);
      expect(SessionStoreKey.isValidHttpsOrigin('not-a-url'), isFalse);
    });
  });

  group('SessionStoreKey key derivation', () {
    test('keyFor encodes normalized origin in base64', () {
      final key = SessionStoreKey.keyFor('HTTPS://Example.com/');
      expect(key.startsWith('opendesign.credential.'), isTrue);
      final payload = utf8.decode(base64Decode(key.substring('opendesign.credential.'.length)));
      expect(payload, 'https://example.com');
    });

    test('keyForScoped scopes by origin AND installation id', () {
      final key = SessionStoreKey.keyForScoped('https://example.com', 'install-abc');
      final payload = utf8.decode(base64Decode(key.substring('opendesign.credential.'.length)));
      expect(payload, 'https://example.com|install-abc');
    });

    test('keyForScoped falls back to anonymous for empty installation id', () {
      final key = SessionStoreKey.keyForScoped('https://example.com', '   ');
      final payload = utf8.decode(base64Decode(key.substring('opendesign.credential.'.length)));
      expect(payload, 'https://example.com|anonymous');
    });

    test('different installation ids produce different keys', () {
      final a = SessionStoreKey.keyForScoped('https://example.com', 'install-a');
      final b = SessionStoreKey.keyForScoped('https://example.com', 'install-b');
      expect(a, isNot(b));
    });

    test('different origins produce different keys', () {
      final a = SessionStoreKey.keyForScoped('https://a.example.com', 'install-x');
      final b = SessionStoreKey.keyForScoped('https://b.example.com', 'install-x');
      expect(a, isNot(b));
    });
  });

  group('Credential', () {
    test('JSON round-trip preserves all fields', () {
      const cred = Credential(
        origin: 'https://example.com',
        bearerToken: 'token-123',
        createdAt: '2026-01-01T00:00:00.000Z',
        grants: ['read', 'write'],
      );
      final decoded = Credential.fromJson(jsonDecode(jsonEncode(cred.toJson())) as Map<String, dynamic>);
      expect(decoded.origin, 'https://example.com');
      expect(decoded.bearerToken, 'token-123');
      expect(decoded.createdAt, '2026-01-01T00:00:00.000Z');
      expect(decoded.grants, ['read', 'write']);
    });

    test('fromJson tolerates missing/malformed fields', () {
      final decoded = Credential.fromJson(<String, dynamic>{});
      expect(decoded.origin, '');
      expect(decoded.bearerToken, '');
      expect(decoded.createdAt, '');
      expect(decoded.grants, isEmpty);
    });
  });

  group('SessionOutcome', () {
    test('SessionOk exposes value and isOk', () {
      const outcome = SessionOk<String>('value');
      expect(outcome.isOk, isTrue);
      expect((outcome as SessionOk<String>).value, 'value');
    });

    test('SessionFail carries a typed failure', () {
      const outcome = SessionFail<int>(SessionFailureMissing('no token'));
      expect(outcome.isOk, isFalse);
      expect((outcome as SessionFail<int>).failure, isA<SessionFailureMissing>());
    });
  });

  group('SecureSessionStore — pure/typed semantics (no keychain)', () {
    test('ephemeral installation id has the documented prefix', () {
      final store = SecureSessionStore();
      expect(store.installationId, startsWith('eph-'));
    });

    test('injected installation id is stored and exposed', () {
      final store = SecureSessionStore(installationId: 'install-test');
      expect(store.installationId, 'install-test');
    });

    test('loadResult on an invalid origin returns SessionFailureInvalidOrigin', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.loadResult('http://not-https.example.com');
      expect(out, isA<SessionFail<Credential?>>());
      expect((out as SessionFail<Credential?>).failure, isA<SessionFailureInvalidOrigin>());
    });

    test('saveResult on empty bearer token returns typed I/O failure', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.saveResult(const Credential(
        origin: 'https://example.com',
        bearerToken: '',
        createdAt: '',
        grants: [],
      ));
      expect(out, isA<SessionFail<void>>());
      expect((out as SessionFail<void>).failure, isA<SessionFailureIo>());
    });

    test('saveResult on invalid origin returns SessionFailureInvalidOrigin', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.saveResult(const Credential(
        origin: 'http://example.com',
        bearerToken: 'token',
        createdAt: '',
        grants: [],
      ));
      expect(out, isA<SessionFail<void>>());
      expect((out as SessionFail<void>).failure, isA<SessionFailureInvalidOrigin>());
    });

    test('removeResult on invalid origin returns typed failure', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.removeResult('notaurl');
      expect(out, isA<SessionFail<void>>());
      expect((out as SessionFail<void>).failure, isA<SessionFailureInvalidOrigin>());
    });

    // Under flutter_test there is no platform keychain; the default plugin
    // path throws MissingPluginException. The store must catch it and surface
    // a typed failure — never throw.
    test('loadResult on a valid origin yields a typed failure, not an exception', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.loadResult('https://example.com');
      expect(out, isA<SessionFail<Credential?>>());
      expect(
        (out as SessionFail<Credential?>).failure,
        anyOf(isA<SessionFailureStorageUnavailable>(), isA<SessionFailureMissing>()),
      );
    });

    test('saveResult on a valid credential yields a typed failure, not an exception', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.saveResult(const Credential(
        origin: 'https://example.com',
        bearerToken: 'token',
        createdAt: '',
        grants: [],
      ));
      expect(out, isA<SessionFail<void>>());
      expect((out as SessionFail<void>).failure, isA<SessionFailureStorageUnavailable>());
    });

    test('listOriginsResult on unavailable storage yields typed failure', () async {
      final store = SecureSessionStore(installationId: 'install-test');
      final out = await store.listOriginsResult();
      expect(out, isA<SessionFail<List<String>>>());
      expect((out as SessionFail<List<String>>).failure, isA<SessionFailureStorageUnavailable>());
    });
  });
}
