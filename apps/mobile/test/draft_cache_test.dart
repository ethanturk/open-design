// Unit tests for the draft cache / run checkpoint store.
//
// Scope: the pure in-memory paths and the JSON-file mirror round-trip at the
// cache API level. The drift-backed store is deliberately NOT exercised here
// (and is out of scope) — this file tests BoundedDraftCache only.
//
// Note: the JSON file mirror uses `dart:io` (File) and is exercised for real
// against a temp directory; no mocks.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import '../lib/core/storage/draft_cache.dart';

void main() {
  group('BoundedDraftCache — in-memory CRUD', () {
    test('upsert + read round-trips a draft', () async {
      final cache = BoundedDraftCache();
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: 'proj-1',
        key: 'composer',
        text: 'hello',
        updatedAtMs: 1000,
      ));
      final got = await cache.readDraft(projectId: 'proj-1', key: 'composer');
      expect(got, isNotNull);
      expect(got!.id, 'd1');
      expect(got.text, 'hello');
      expect(got.updatedAtMs, 1000);
    });

    test('upsert normalizes missing id and timestamp', () async {
      final cache = BoundedDraftCache();
      await cache.upsertDraft(const DraftRecord(
        id: '',
        projectId: 'proj-1',
        key: 'composer',
        text: 'x',
        updatedAtMs: 0,
      ));
      final got = await cache.readDraft(projectId: 'proj-1', key: 'composer');
      expect(got!.id, 'draft-proj-1-composer');
      expect(got.updatedAtMs, greaterThan(0));
    });

    test('upsert ignores records missing projectId or key', () async {
      final cache = BoundedDraftCache();
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: '',
        key: 'composer',
        text: 'x',
        updatedAtMs: 1000,
      ));
      await cache.upsertDraft(const DraftRecord(
        id: 'd2',
        projectId: 'proj-1',
        key: '',
        text: 'x',
        updatedAtMs: 1000,
      ));
      expect(await cache.readDraft(projectId: '', key: 'composer'), isNull);
      expect(await cache.readDraft(projectId: 'proj-1', key: ''), isNull);
    });

    test('deleteDraft removes the record', () async {
      final cache = BoundedDraftCache();
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: 'proj-1',
        key: 'composer',
        text: 'x',
        updatedAtMs: 1000,
      ));
      await cache.deleteDraft(projectId: 'proj-1', key: 'composer');
      expect(await cache.readDraft(projectId: 'proj-1', key: 'composer'), isNull);
    });

    test('upsert overwrites the same (projectId, key) slot', () async {
      final cache = BoundedDraftCache();
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: 'proj-1',
        key: 'composer',
        text: 'first',
        updatedAtMs: 1000,
      ));
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: 'proj-1',
        key: 'composer',
        text: 'second',
        updatedAtMs: 2000,
      ));
      final got = await cache.readDraft(projectId: 'proj-1', key: 'composer');
      expect(got!.text, 'second');
      expect(got.updatedAtMs, 2000);
    });
  });

  group('BoundedDraftCache — bounds and eviction', () {
    test('evicts oldest drafts beyond maxDrafts', () async {
      final cache = BoundedDraftCache(maxDrafts: 3, maxCheckpoints: 20);
      for (var i = 0; i < 5; i++) {
        await cache.upsertDraft(DraftRecord(
          id: 'd$i',
          projectId: 'proj-1',
          key: 'key-$i',
          text: 'text-$i',
          updatedAtMs: 1000 + i,
        ));
      }
      // Oldest two (key-0, key-1) evicted; remaining three by recency.
      expect(await cache.readDraft(projectId: 'proj-1', key: 'key-0'), isNull);
      expect(await cache.readDraft(projectId: 'proj-1', key: 'key-1'), isNull);
      expect(await cache.readDraft(projectId: 'proj-1', key: 'key-2'), isNotNull);
      expect(await cache.readDraft(projectId: 'proj-1', key: 'key-4'), isNotNull);
    });

    test('evicts oldest checkpoints beyond maxCheckpoints', () async {
      final cache = BoundedDraftCache(maxDrafts: 50, maxCheckpoints: 2);
      for (var i = 0; i < 4; i++) {
        await cache.saveCheckpoint(RunCheckpoint(
          runId: 'run-$i',
          lastEventId: i,
          savedAtMs: 1000 + i,
        ));
      }
      expect(await cache.readCheckpoint('run-0'), isNull);
      expect(await cache.readCheckpoint('run-1'), isNull);
      expect((await cache.readCheckpoint('run-2'))!.lastEventId, 2);
      expect((await cache.readCheckpoint('run-3'))!.lastEventId, 3);
    });

    test('saveCheckpoint ignores empty runId', () async {
      final cache = BoundedDraftCache();
      await cache.saveCheckpoint(const RunCheckpoint(
        runId: '',
        lastEventId: 1,
        savedAtMs: 1000,
      ));
      expect(await cache.readCheckpoint(''), isNull);
    });

    test('saveCheckpoint normalizes missing savedAtMs', () async {
      final cache = BoundedDraftCache();
      await cache.saveCheckpoint(const RunCheckpoint(
        runId: 'run-1',
        lastEventId: 7,
        savedAtMs: 0,
      ));
      final got = await cache.readCheckpoint('run-1');
      expect(got!.savedAtMs, greaterThan(0));
      expect(got.lastEventId, 7);
    });
  });

  group('BoundedDraftCache — JSON file mirror round-trip', () {
    late Directory tmp;

    setUp(() async {
      tmp = await Directory.systemTemp.createTemp('draft_cache_test_');
    });

    tearDown(() async {
      if (tmp.existsSync()) await tmp.delete(recursive: true);
    });

    test('persists drafts/checkpoints to disk and reloads them', () async {
      final file = File('${tmp.path}/drafts.json');
      final cache = BoundedDraftCache(filePath: file.path);
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: 'proj-1',
        key: 'composer',
        text: 'persist me',
        updatedAtMs: 1234,
      ));
      await cache.saveCheckpoint(const RunCheckpoint(
        runId: 'run-1',
        lastEventId: 42,
        savedAtMs: 5678,
      ));

      expect(await file.exists(), isTrue);

      final reloaded = BoundedDraftCache(filePath: file.path);
      final draft = await reloaded.readDraft(projectId: 'proj-1', key: 'composer');
      expect(draft, isNotNull);
      expect(draft!.text, 'persist me');
      expect(draft.updatedAtMs, 1234);
      final checkpoint = await reloaded.readCheckpoint('run-1');
      expect(checkpoint, isNotNull);
      expect(checkpoint!.lastEventId, 42);
      expect(checkpoint.savedAtMs, 5678);
    });

    test('a corrupt file yields an empty cache rather than a crash', () async {
      final file = File('${tmp.path}/corrupt.json');
      await file.writeAsString('{ not valid json');
      final cache = BoundedDraftCache(filePath: file.path);
      expect(await cache.readDraft(projectId: 'proj-1', key: 'composer'), isNull);
      expect(await cache.readCheckpoint('run-1'), isNull);
    });

    test('reset wipes in-memory state and the backing file', () async {
      final file = File('${tmp.path}/drafts.json');
      final cache = BoundedDraftCache(filePath: file.path);
      await cache.upsertDraft(const DraftRecord(
        id: 'd1',
        projectId: 'proj-1',
        key: 'composer',
        text: 'x',
        updatedAtMs: 1000,
      ));
      expect(await file.exists(), isTrue);
      await cache.reset();
      expect(await file.exists(), isFalse);
      expect(await cache.readDraft(projectId: 'proj-1', key: 'composer'), isNull);
    });
  });
}
