/// DTOs for the OpenDesign v1 mobile API surface. Pure Dart, no Flutter.
/// Unknown enum values and absent fields are modeled explicitly — never
/// silently coerced.
library v1_dto;

/// helpers for safe jsonFromMap access
String _s(Map<String, dynamic> m, String k, [String def = '']) => m[k] as String? ?? def;
int _i(Map<String, dynamic> m, String k, [int def = 0]) => (m[k] as num?)?.toInt() ?? def;
int? _ni(Map<String, dynamic> m, String k) => (m[k] as num?)?.toInt();
bool _b(Map<String, dynamic> m, String k, [bool def = false]) => m[k] as bool? ?? def;
Map<String, dynamic>? _m(Map<String, dynamic> m, String k) => m[k] is Map<String, dynamic> ? m[k] as Map<String, dynamic> : null;
List<String> _list(Map<String, dynamic> m, String k) => (m[k] as List<dynamic>?)?.map((e) => e.toString()).toList() ?? const [];

class V1Bootstrap {
  final String apiVersion;
  final String instanceId;
  final int serverTime;
  final bool ownerConfigured;
  final List<String> grants;
  final V1Features features;
  final V1UploadConstraints uploadConstraints;

  const V1Bootstrap({required this.apiVersion, required this.instanceId, required this.serverTime, required this.ownerConfigured, required this.grants, required this.features, required this.uploadConstraints});

  bool hasGrant(String grant) => grants.contains(grant);

  factory V1Bootstrap.jsonFromMap(Map<String, dynamic> m) => V1Bootstrap(
        apiVersion: _s(m, 'apiVersion', 'v1'),
        instanceId: _s(m, 'instanceId'),
        serverTime: _i(m, 'serverTime'),
        ownerConfigured: _b(m, 'ownerConfigured'),
        grants: _list(m, 'grants'),
        features: V1Features.jsonFromMap(_m(m, 'features') ?? const {}),
        uploadConstraints: V1UploadConstraints.jsonFromMap(_m(m, 'uploadConstraints') ?? const {}),
      );
}

class V1Features {
  final bool generation;
  final bool uploads;
  final bool previews;
  final bool exports;
  final bool projects;
  final bool runs;
  final bool files;
  final bool preview;

  const V1Features({this.generation = false, this.uploads = false, this.previews = false, this.exports = false, this.projects = false, this.runs = false, this.files = false, this.preview = false});

  factory V1Features.jsonFromMap(Map<String, dynamic> m) => V1Features(
        generation: _b(m, 'generation'),
        uploads: _b(m, 'uploads'),
        previews: _b(m, 'previews'),
        exports: _b(m, 'exports'),
        projects: _b(m, 'projects'),
        runs: _b(m, 'runs'),
        files: _b(m, 'files'),
        preview: _b(m, 'preview'),
      );
}

class V1UploadConstraints {
  final int maxFilesPerRequest;
  final int maxFileBytes;

  const V1UploadConstraints({this.maxFilesPerRequest = 0, this.maxFileBytes = 0});

  factory V1UploadConstraints.jsonFromMap(Map<String, dynamic> m) => V1UploadConstraints(
        maxFilesPerRequest: _i(m, 'maxFilesPerRequest'),
        maxFileBytes: _i(m, 'maxFileBytes'),
      );
}

class V1ActiveRun {
  final String id;
  final String status;

  const V1ActiveRun({required this.id, required this.status});

  factory V1ActiveRun.jsonFromMap(Map<String, dynamic> m) => V1ActiveRun(id: _s(m, 'id'), status: _s(m, 'status'));
}

class V1ProjectSummary {
  final String id;
  final String name;
  final String? kind;
  final int updatedAt;
  final int revision;
  final String? defaultConversationId;
  final V1ActiveRun? activeRun;

  const V1ProjectSummary({required this.id, required this.name, this.kind, required this.updatedAt, required this.revision, this.defaultConversationId, this.activeRun});

  factory V1ProjectSummary.jsonFromMap(Map<String, dynamic> m) {
    final ar = _m(m, 'activeRun');
    return V1ProjectSummary(
      id: _s(m, 'id'),
      name: _s(m, 'name'),
      kind: m['kind'] as String?,
      updatedAt: _i(m, 'updatedAt'),
      revision: _i(m, 'revision'),
      defaultConversationId: m['defaultConversationId'] as String?,
      activeRun: ar == null ? null : V1ActiveRun.jsonFromMap(ar),
    );
  }
}

class V1ProjectDetail extends V1ProjectSummary {
  final int createdAt;
  final String? skillId;
  final String? designSystemId;
  final String? pendingPrompt;
  final String? entryFile;

  const V1ProjectDetail({required super.id, required super.name, super.kind, required super.updatedAt, required super.revision, super.defaultConversationId, super.activeRun, required this.createdAt, this.skillId, this.designSystemId, this.pendingPrompt, this.entryFile});

  factory V1ProjectDetail.jsonFromMap(Map<String, dynamic> m) {
    final ar = _m(m, 'activeRun');
    return V1ProjectDetail(
      id: _s(m, 'id'), name: _s(m, 'name'), kind: m['kind'] as String?,
      updatedAt: _i(m, 'updatedAt'), revision: _i(m, 'revision'),
      defaultConversationId: m['defaultConversationId'] as String?,
      activeRun: ar == null ? null : V1ActiveRun.jsonFromMap(ar), createdAt: _i(m, 'createdAt'),
      skillId: m['skillId'] as String?, designSystemId: m['designSystemId'] as String?,
      pendingPrompt: m['pendingPrompt'] as String?, entryFile: m['entryFile'] as String?,
    );
  }
}

class V1ProjectPage {
  final List<V1ProjectSummary> items;
  final String? nextCursor;
  final bool hasMore;

  const V1ProjectPage({required this.items, this.nextCursor, required this.hasMore});

  factory V1ProjectPage.jsonFromMap(Map<String, dynamic> m) => V1ProjectPage(
        items: (m['items'] as List<dynamic>?)
                ?.whereType<Map<String, dynamic>>()
                .map(V1ProjectSummary.jsonFromMap)
                .toList() ??
            const [],
        nextCursor: m['nextCursor'] as String?,
        hasMore: _b(m, 'hasMore'),
      );
}

class V1RunStatus {
  final String id;
  final String? projectId;
  final String? conversationId;
  final String? assistantMessageId;
  final String? clientRequestId;
  final String? agentId;
  final String status;
  final int? lastEventId;
  final String? resultDeliveryState;
  final int? createdAt;
  final int? updatedAt;

  const V1RunStatus({required this.id, this.projectId, this.conversationId, this.assistantMessageId, this.clientRequestId, this.agentId, required this.status, this.lastEventId, this.resultDeliveryState, this.createdAt, this.updatedAt});

  factory V1RunStatus.jsonFromMap(Map<String, dynamic> m) => V1RunStatus(
        id: _s(m, 'id'),
        projectId: m['projectId'] as String?,
        conversationId: m['conversationId'] as String?,
        assistantMessageId: m['assistantMessageId'] as String?,
        clientRequestId: m['clientRequestId'] as String?,
        agentId: m['agentId'] as String?,
        status: _s(m, 'status'),
        lastEventId: _ni(m, 'lastEventId'),
        resultDeliveryState: m['resultDeliveryState'] as String?,
        createdAt: _ni(m, 'createdAt'),
        updatedAt: _ni(m, 'updatedAt'),
      );
}

class V1CreateRunResponse {
  final String runId;
  final String? conversationId;
  final String? assistantMessageId;
  final String? clientRequestId;
  final bool reused;
  final String eventsUrl;

  const V1CreateRunResponse({required this.runId, this.conversationId, this.assistantMessageId, this.clientRequestId, required this.reused, required this.eventsUrl});

  factory V1CreateRunResponse.jsonFromMap(Map<String, dynamic> m) => V1CreateRunResponse(
        runId: _s(m, 'runId'),
        conversationId: m['conversationId'] as String?,
        assistantMessageId: m['assistantMessageId'] as String?,
        clientRequestId: m['clientRequestId'] as String?,
        reused: _b(m, 'reused'),
        eventsUrl: _s(m, 'eventsUrl'),
      );
}
