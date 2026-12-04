import 'package:flutter/services.dart';

import 'atlas_api.dart';

class NativeCapture {
  const NativeCapture();

  static const _channel = MethodChannel('field_atlas/capture');

  Future<Json> command(String name, Json lease, [Json extra = const {}]) async {
    final result = await _channel.invokeMapMethod<String, dynamic>(name, {
      'accountId': lease['accountId'],
      'sessionId': lease['sessionId'],
      ...extra,
    });
    return result ?? {};
  }

  Future<Json> start(Json lease, {required bool screenOff}) =>
      command('start', lease, {
        'deviceId': lease['deviceId'],
        'consentEpoch': lease['consentEpoch'],
        'captureExpiresAt': lease['captureUntil'],
        'serverStartedAt': lease['startedAt'],
        'screenOff': screenOff,
      });

  Future<List<Json>> peek(Json lease) async {
    final samples = await _channel.invokeListMethod<Map>('peek', {
      'accountId': lease['accountId'],
      'sessionId': lease['sessionId'],
      'limit': 100,
    });
    return (samples ?? [])
        .map((sample) => Map<String, dynamic>.from(sample))
        .toList();
  }
}
