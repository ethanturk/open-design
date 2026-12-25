import 'package:flutter_test/flutter_test.dart';

import '../lib/core/api/dto.dart';

void main() {
  test('V1Bootstrap.jsonFromMap parses a realistic fixture', () {
    final map = <String, dynamic>{
      'apiVersion': 'v1',
      'instanceId': 'inst-example-0001',
      'serverTime': 1735689600,
      'ownerConfigured': true,
      'grants': ['projects:read', 'runs:write'],
      'features': <String, dynamic>{
        'generation': true,
        'uploads': false,
        'previews': true,
        'exports': false,
        'projects': true,
        'runs': true,
        'files': true,
        'preview': true,
      },
      'uploadConstraints': <String, dynamic>{
        'maxFilesPerRequest': 5,
        'maxFileBytes': 10485760,
      },
    };

    final b = V1Bootstrap.jsonFromMap(map);

    expect(b.apiVersion, 'v1');
    expect(b.instanceId, 'inst-example-0001');
    expect(b.serverTime, 1735689600);
    expect(b.ownerConfigured, isTrue);
    expect(b.grants, ['projects:read', 'runs:write']);
    expect(b.hasGrant('runs:write'), isTrue);
    expect(b.hasGrant('admin'), isFalse);
    expect(b.features.generation, isTrue);
    expect(b.features.uploads, isFalse);
    expect(b.features.preview, isTrue);
    expect(b.uploadConstraints.maxFilesPerRequest, 5);
    expect(b.uploadConstraints.maxFileBytes, 10485760);
  });

  test('V1ProjectDetail.jsonFromMap parses a realistic fixture', () {
    final map = <String, dynamic>{
      'id': 'proj-example-0001',
      'name': 'Example Deck',
      'kind': 'deck',
      'updatedAt': 1735690000,
      'revision': 12,
      'createdAt': 1735600000,
      'defaultConversationId': 'conv-example-0001',
      'skillId': 'skill-deck',
      'designSystemId': 'ds-ivory',
      'pendingPrompt': 'polish the outline',
      'entryFile': 'index.md',
      'activeRun': <String, dynamic>{'id': 'run-example-0001', 'status': 'running'},
    };

    final p = V1ProjectDetail.jsonFromMap(map);

    expect(p.id, 'proj-example-0001');
    expect(p.name, 'Example Deck');
    expect(p.kind, 'deck');
    expect(p.updatedAt, 1735690000);
    expect(p.revision, 12);
    expect(p.createdAt, 1735600000);
    expect(p.defaultConversationId, 'conv-example-0001');
    expect(p.skillId, 'skill-deck');
    expect(p.designSystemId, 'ds-ivory');
    expect(p.pendingPrompt, 'polish the outline');
    expect(p.entryFile, 'index.md');
    expect(p.activeRun, isNotNull);
    expect(p.activeRun!.id, 'run-example-0001');
    expect(p.activeRun!.status, 'running');
  });

  test('V1RunStatus.jsonFromMap parses a realistic fixture', () {
    final map = <String, dynamic>{
      'id': 'run-example-0001',
      'projectId': 'proj-example-0001',
      'conversationId': 'conv-example-0001',
      'assistantMessageId': 'msg-example-0001',
      'clientRequestId': 'req-example-0001',
      'agentId': 'agent-example-0001',
      'status': 'running',
      'lastEventId': 42,
      'resultDeliveryState': 'pending',
      'createdAt': 1735689000,
      'updatedAt': 1735690000,
    };

    final r = V1RunStatus.jsonFromMap(map);

    expect(r.id, 'run-example-0001');
    expect(r.projectId, 'proj-example-0001');
    expect(r.conversationId, 'conv-example-0001');
    expect(r.assistantMessageId, 'msg-example-0001');
    expect(r.clientRequestId, 'req-example-0001');
    expect(r.agentId, 'agent-example-0001');
    expect(r.status, 'running');
    expect(r.lastEventId, 42);
    expect(r.resultDeliveryState, 'pending');
    expect(r.createdAt, 1735689000);
    expect(r.updatedAt, 1735690000);
  });

  test('V1ProjectPage.jsonFromMap parses a page with nested summaries', () {
    final map = <String, dynamic>{
      'items': [
        <String, dynamic>{
          'id': 'proj-example-0001',
          'name': 'Example Deck',
          'kind': 'deck',
          'updatedAt': 1735690000,
          'revision': 12,
          'activeRun': <String, dynamic>{'id': 'run-example-0001', 'status': 'running'},
        },
        <String, dynamic>{
          'id': 'proj-example-0002',
          'name': 'Example Notes',
          'updatedAt': 1735691000,
          'revision': 3,
        },
      ],
      'nextCursor': 'cursor-example-0001',
      'hasMore': true,
    };

    final page = V1ProjectPage.jsonFromMap(map);

    expect(page.items, hasLength(2));
    expect(page.items[0].id, 'proj-example-0001');
    expect(page.items[0].activeRun?.status, 'running');
    expect(page.items[1].kind, isNull);
    expect(page.items[1].activeRun, isNull);
    expect(page.nextCursor, 'cursor-example-0001');
    expect(page.hasMore, isTrue);
  });
}
