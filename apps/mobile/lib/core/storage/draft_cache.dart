/// Local draft/cache interface. No drift dependency is imported here — the
/// implementation binds to a drift-generated database; this file only fixes
/// the contract so the feature layer can consume it without knowing the
/// backing store.
///
/// Rules from the plan (enforced by the implementation, not by this file):
///  - drafts never sync or submit automatically;
///  - sensitive cached content is encrypted;
///  - cache size and lifetime are bounded;
///  - checkpointed SSE `lastEventId` is persisted after applying each event.
///
/// THIS FILE IS NOT DEVICE-VERIFIED. It implements an in-memory /
/// local-file-backed cache (JSON on disk). The real native drift store is
/// DEFERRED — do not claim offline draft sync works.
library draft_cache;

import 'dart:convert';
import 'dart:io';

class DraftRecord {
  final String id;
  final String projectId;
  final String key; // e.g. 'composer'
  final String text;
  final int updatedAtMs;

  const DraftRecord({
    required this.id,
    required this.projectId,
    required this.key,
    required this.text,
    required this.updatedAtMs,
  });

  Map<String, dynamic> toJson() => {
        'id': id,
        'projectId': projectId,
        'key': key,
        'text': text,
        'updatedAtMs': updatedAtMs,
      };

  factory DraftRecord.fromJson(Map<String, dynamic> m) => DraftRecord(
        id: m['id'] as String? ?? '',
        projectId: m['projectId'] as String? ?? '',
        key: m['key'] as String? ?? '',
        text: m['text'] as String? ?? '',
        updatedAtMs: (m['updatedAtMs'] as int?) ?? 0,
      );
}

class RunCheckpoint {
  final String runId;
  final int lastEventId;
  final int savedAtMs;

  const RunCheckpoint({required this.runId, required this.lastEventId, required this.savedAtMs});

  Map<String, dynamic> toJson() => {
        'runId': runId,
        'lastEventId': lastEventId,
        'savedAtMs': savedAtMs,
      };

  factory RunCheckpoint.fromJson(Map<String, dynamic> m) => RunCheckpoint(
        runId: m['runId'] as String? ?? '',
        lastEventId: (m['lastEventId'] as int?) ?? 0,
        savedAtMs: (m['savedAtMs'] as int?) ?? 0,
      );
}

/// Interface over a bounded, indexed metadata store. Any drift-generated
/// implementation must keep this exact surface.
abstract class DraftCache {
  Future<DraftRecord?> readDraft({required String projectId, required String key});

  Future<void> upsertDraft(DraftRecord record);

  Future<void> deleteDraft({required String projectId, required String key});

  Future<RunCheckpoint?> readCheckpoint(String runId);

  Future<void> saveCheckpoint(RunCheckpoint checkpoint);

  Future<void> enforceBounds();
}

/// In-memory / local-file-backed implementation.
///
/// Storage semantics:
///  - Drafts and checkpoints are kept in a bounded in-memory map.
///  - When [filePath] is provided, the same map is mirrored to a single JSON
///    file (atomic write via temp + rename). A fresh instance reads the file
///    back on `init()`.
///  - Bounds: at most [maxDrafts] draft records (evicted oldest-first by
///    `updatedAtMs`) and at most [maxCheckpoints] checkpoints.
///  - This is NOT offline sync. No network, no encryption, no drift.
class BoundedDraftCache implements DraftCache {
  BoundedDraftCache({
    this.maxDrafts = 50,
    this.maxCheckpoints = 20,
    this.filePath,
  });

  final int maxDrafts;
  final int maxCheckpoints;
  final String? filePath;

  final Map<String, DraftRecord> _drafts = {};
  final Map<String, RunCheckpoint> _checkpoints = {};

  bool _loaded = false;

  File get _jsonFile {
    final path = filePath!;
    return File(path);
  }

  Future<void> _ensureLoaded() async {
    if (_loaded) return;
    _loaded = true;
    final path = filePath;
    if (path == null) return;
    try {
      final file = _jsonFile;
      if (!await file.exists()) return;
      final decoded = jsonDecode(await file.readAsString()) as Map<String, dynamic>;
      final drafts = (decoded['drafts'] as List<dynamic>?) ?? const [];
      for (final item in drafts) {
        final record = DraftRecord.fromJson(item as Map<String, dynamic>);
        if (record.projectId.isNotEmpty && record.key.isNotEmpty) {
          _drafts[_draftKey(record.projectId, record.key)] = record;
        }
      }
      final checkpoints = (decoded['checkpoints'] as List<dynamic>?) ?? const [];
      for (final item in checkpoints) {
        final checkpoint = RunCheckpoint.fromJson(item as Map<String, dynamic>);
        if (checkpoint.runId.isNotEmpty) _checkpoints[checkpoint.runId] = checkpoint;
      }
    } catch (_) {
      // Corrupt/unreadable file: start empty rather than crash the app.
      _drafts.clear();
      _checkpoints.clear();
    }
  }

  Future<void> _persist() async {
    final path = filePath;
    if (path == null) return;
    try {
      final file = _jsonFile;
      final payload = jsonEncode({
        'drafts': _drafts.values.map((d) => d.toJson()).toList(),
        'checkpoints': _checkpoints.values.map((c) => c.toJson()).toList(),
      });
      final tmp = File('${file.path}.tmp');
      await tmp.writeAsString(payload);
      await tmp.rename(file.path);
    } catch (_) {
      // Persistence is best-effort; in-memory state remains authoritative
      // for this session. Never fail draft writes on IO errors.
    }
  }

  static String _draftKey(String projectId, String key) => '$projectId::$key';

  @override
  Future<DraftRecord?> readDraft({required String projectId, required String key}) async {
    await _ensureLoaded();
    return _drafts[_draftKey(projectId, key)];
  }

  @override
  Future<void> upsertDraft(DraftRecord record) async {
    await _ensureLoaded();
    if (record.projectId.isEmpty || record.key.isEmpty) return;
    final normalized = DraftRecord(
      id: record.id.isEmpty ? 'draft-${record.projectId}-${record.key}' : record.id,
      projectId: record.projectId,
      key: record.key,
      text: record.text,
      updatedAtMs: record.updatedAtMs > 0 ? record.updatedAtMs : DateTime.now().millisecondsSinceEpoch,
    );
    _drafts[_draftKey(record.projectId, record.key)] = normalized;
    await enforceBounds();
    await _persist();
  }

  @override
  Future<void> deleteDraft({required String projectId, required String key}) async {
    await _ensureLoaded();
    _drafts.remove(_draftKey(projectId, key));
    await _persist();
  }

  @override
  Future<RunCheckpoint?> readCheckpoint(String runId) async {
    await _ensureLoaded();
    return _checkpoints[runId];
  }

  @override
  Future<void> saveCheckpoint(RunCheckpoint checkpoint) async {
    await _ensureLoaded();
    if (checkpoint.runId.isEmpty) return;
    final normalized = RunCheckpoint(
      runId: checkpoint.runId,
      lastEventId: checkpoint.lastEventId,
      savedAtMs: checkpoint.savedAtMs > 0 ? checkpoint.savedAtMs : DateTime.now().millisecondsSinceEpoch,
    );
    _checkpoints[normalized.runId] = normalized;
    await _enforceCheckpointBounds();
    await _persist();
  }

  /// Drop oldest drafts/checkpoints beyond configured bounds. Oldest-first:
  /// lowest `updatedAtMs` / `savedAtMs` evicted first.
  @override
  Future<void> enforceBounds() async {
    await _ensureLoaded();
    await _enforceDraftBounds();
    await _enforceCheckpointBounds();
  }

  Future<void> _enforceDraftBounds() async {
    if (_drafts.length <= maxDrafts) return;
    final sorted = _drafts.values.toList()
      ..sort((a, b) => a.updatedAtMs.compareTo(b.updatedAtMs));
    final excess = _drafts.length - maxDrafts;
    for (var i = 0; i < excess; i++) {
      _drafts.remove(_draftKey(sorted[i].projectId, sorted[i].key));
    }
  }

  Future<void> _enforceCheckpointBounds() async {
    if (_checkpoints.length <= maxCheckpoints) return;
    final sorted = _checkpoints.values.toList()
      ..sort((a, b) => a.savedAtMs.compareTo(b.savedAtMs));
    final excess = _checkpoints.length - maxCheckpoints;
    for (var i = 0; i < excess; i++) {
      _checkpoints.remove(sorted[i].runId);
    }
  }

  /// Used by the test harness / diagnostics; wipes all in-memory state and
  /// deletes the backing file if any. Never called automatically.
  Future<void> reset() async {
    _drafts.clear();
    _checkpoints.clear();
    _loaded = false;
    final path = filePath;
    if (path != null) {
      try {
        final file = _jsonFile;
        if (await file.exists()) await file.delete();
      } catch (_) {}
    }
  }
}
