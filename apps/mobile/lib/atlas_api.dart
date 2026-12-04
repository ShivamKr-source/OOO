import 'dart:convert';

import 'package:http/http.dart' as http;

import 'config.dart';

typedef Json = Map<String, dynamic>;

class AtlasRequestFailure implements Exception {
  const AtlasRequestFailure(this.status, this.code, this.message);

  final int status;
  final String code;
  final String message;

  @override
  String toString() => message;
}

class AtlasApi {
  AtlasApi(this.origin, this.client);

  final String origin;
  final http.Client client;

  Future<Json> get(String token, String path, [Map<String, String>? query]) =>
      _request('GET', token, path, query: query);

  Future<Json> post(
    String token,
    String path,
    Json data, {
    String? idempotencyKey,
  }) =>
      _request('POST', token, path, data: data, idempotencyKey: idempotencyKey);

  Future<Json> _request(
    String method,
    String token,
    String path, {
    Map<String, String>? query,
    Json? data,
    String? idempotencyKey,
  }) async {
    if (origin.isEmpty) throw StateError('Configure the Field Atlas API.');
    final url = Uri.parse('$origin/v1/$path').replace(queryParameters: query);
    if (!localAuth && url.scheme != 'https') {
      throw StateError('The Field Atlas API must use HTTPS.');
    }
    final request = http.Request(method, url)
      ..headers['Authorization'] = 'Bearer $token';
    if (idempotencyKey != null) {
      request.headers['Idempotency-Key'] = idempotencyKey;
    }
    if (data != null) {
      request.headers['Content-Type'] = 'application/json';
      request.body = jsonEncode(data);
    }
    final stream = await client
        .send(request)
        .timeout(const Duration(seconds: 8));
    final response = await http.Response.fromStream(stream)
        .timeout(const Duration(seconds: 8));
    Json body = {};
    if (response.body.isNotEmpty) {
      final decoded = jsonDecode(response.body);
      if (decoded is Json) body = decoded;
    }
    if (response.statusCode >= 400) {
      throw AtlasRequestFailure(
        response.statusCode,
        body['code'] as String? ?? 'request_failed',
        body['message']?.toString() ?? 'The atlas server is unavailable.',
      );
    }
    return body;
  }
}

List<Json> objects(Object? value) => (value as List? ?? []).cast<Json>();
