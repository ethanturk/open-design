/// Typed HTTP client for the OpenDesign v1 mobile API.
///
/// This is a skeleton: every method has a defined contract and a TODO-free
/// code path that either returns a typed value or throws `V1Failure`.
/// Implementations build on `dio` and consume the DTOs in `dto.dart`.
///
/// The client is the ONLY holder of the bearer token. Preview URLs issued by
/// the server are deliberately not fetched through Dio — see
/// `core/preview/preview_renderer.dart` for isolation rules.
library v1_client;

import 'dart:typed_data';

import 'package:dio/dio.dart';

import 'dto.dart';

/// Typed failure kinds so callers can degrade predictably.
enum V1FailureKind { unauthorized, forbidden, notFound, conflict, rateLimited, server, network, unknown }

class V1Failure implements Exception {
  final V1FailureKind kind;
  final int? statusCode;
  final String message;

  const V1Failure({required this.kind, this.statusCode, required this.message});

  @override
  String toString() => 'V1Failure($kind, ${statusCode ?? '-'}): $message';
}

/// Interface for SSE decoding. Kept separate so the frame parser can be
/// swapped with a mock or replayed from a fixture without HTTP.
abstract class SseEventDecoder {
  /// Feed a chunk of raw bytes/text; return decoded events.
  List<SseEvent> decode(List<int> bytes);

  /// Reset decoder state (e.g. on reconnect replay).
  void reset();
}

class SseEvent {
  final String event; // e.g. 'message', 'run.status', 'unknown'
  final String? id;
  final String data;

  const SseEvent({required this.event, this.id, required this.data});
}

class V1Client {
  V1Client({
    required Dio dio,
    required this.baseUrl,
    required this.bearerToken,
    required this.sseDecoder,
  }) : _dio = dio;

  final Dio _dio;
  final String baseUrl;
  final String bearerToken;
  final SseEventDecoder sseDecoder;

  Map<String, dynamic> get _headers => {
        'Authorization': 'Bearer $bearerToken',
        'Accept': 'application/json',
      };

  V1Failure _classify(DioException e) {
    final code = e.response?.statusCode;
    final kind = switch (code) {
      401 => V1FailureKind.unauthorized,
      403 => V1FailureKind.forbidden,
      404 => V1FailureKind.notFound,
      409 => V1FailureKind.conflict,
      429 => V1FailureKind.rateLimited,
      _ => code != null && code >= 500
          ? V1FailureKind.server
          : e.type == DioExceptionType.connectionError
              ? V1FailureKind.network
              : V1FailureKind.unknown,
    };
    return V1Failure(kind: kind, statusCode: code, message: e.message ?? 'request failed');
  }

  /// GET /api/v1/bootstrap — the only call that should run before anything
  /// else. Validates the key and returns grants/features.
  Future<V1Bootstrap> bootstrap() async {
    try {
      final res = await _dio.getUri(
        Uri.parse('$baseUrl/api/v1/bootstrap'),
        options: Options(headers: _headers),
      );
      final data = res.data;
      if (data is! Map) throw V1Failure(kind: V1FailureKind.unknown, message: 'bootstrap returned non-object');
      return V1Bootstrap.jsonFromMap(Map<String, dynamic>.from(data));
    } on DioException catch (e) {
      throw _classify(e);
    }
  }

  /// GET /api/v1/projects?cursor=&limit= — cursor-paged project list.
  Future<V1ProjectPage> listProjects({String? cursor, int limit = 20}) async {
    try {
      final res = await _dio.getUri(
        Uri.parse('$baseUrl/api/v1/projects').replace(queryParameters: {
          if (cursor != null) 'cursor': cursor,
          'limit': '$limit',
        }),
        options: Options(headers: _headers),
      );
      final data = res.data;
      if (data is! Map) throw V1Failure(kind: V1FailureKind.unknown, message: 'projects returned non-object');
      return V1ProjectPage.jsonFromMap(Map<String, dynamic>.from(data));
    } on DioException catch (e) {
      throw _classify(e);
    }
  }

  /// GET /api/v1/projects/{id}
  Future<V1ProjectDetail> getProject(String id) async {
    try {
      final res = await _dio.getUri(
        Uri.parse('$baseUrl/api/v1/projects/$id'),
        options: Options(headers: _headers),
      );
      final data = res.data;
      if (data is! Map) throw V1Failure(kind: V1FailureKind.unknown, message: 'project returned non-object');
      return V1ProjectDetail.jsonFromMap(Map<String, dynamic>.from(data));
    } on DioException catch (e) {
      throw _classify(e);
    }
  }

  /// POST /api/v1/runs — start a run. 202 Accepted per plan.
  Future<V1CreateRunResponse> createRun({
    required String projectId,
    required String conversationId,
    required String clientRequestId,
    required String message,
    String? agentId,
    String? sessionMode,
  }) async {
    try {
      final res = await _dio.postUri(
        Uri.parse('$baseUrl/api/v1/runs'),
        data: {
          'projectId': projectId,
          'conversationId': conversationId,
          'clientRequestId': clientRequestId,
          'message': message,
          if (agentId != null) 'agentId': agentId,
          if (sessionMode != null) 'sessionMode': sessionMode,
        },
        options: Options(headers: _headers),
      );
      final data = res.data;
      if (data is! Map) throw V1Failure(kind: V1FailureKind.unknown, message: 'run create returned non-object');
      return V1CreateRunResponse.jsonFromMap(Map<String, dynamic>.from(data));
    } on DioException catch (e) {
      throw _classify(e);
    }
  }
  /// POST /api/v1/runs/{id}/cancel
  Future<void> cancelRun(String runId) async {
    try {
      await _dio.postUri(
        Uri.parse('$baseUrl/api/v1/runs/$runId/cancel'),
        options: Options(headers: _headers),
      );
    } on DioException catch (e) {
      throw _classify(e);
    }
  }
  /// Stream SSE events from eventsUrl for a run. The returned Stream emits
  /// `SseEvent`s; the caller is responsible for checkpointing lastEventId
  /// after applying each event. Note: eventsUrl may be a relative path —
  /// resolve against [baseUrl] before subscribing.
  Stream<SseEvent> events({required String eventsUrl, int? after}) async* {
    final raw = Uri.parse(eventsUrl);
    final base = Uri.parse(baseUrl);
    final uri = raw.hasAuthority ? raw : base.replace(path: '${base.path}/${raw.path.replaceFirst('/', '')}');
    final effectiveUri = after != null ? _withQuery(uri, 'after', '$after') : uri;
    try {
      final res = await _dio.getUri(
        effectiveUri,
        options: Options(headers: _headers, responseType: ResponseType.stream),
      );
      final body = res.data as ResponseBody;
      // Production decoder must handle split UTF-8 and multi-event chunks.
      await for (final chunk in body.stream) {
        for (final ev in sseDecoder.decode(Uint8List.fromList(chunk))) yield ev;
      }
    } on DioException catch (e) {
      throw _classify(e);
    }
  }
  Uri _withQuery(Uri base, String key, String value) {
    final qp = Map<String, String>.from(base.queryParameters);
    if (!qp.containsKey(key)) qp[key] = value;
    return base.replace(queryParameters: qp);
  }
}
