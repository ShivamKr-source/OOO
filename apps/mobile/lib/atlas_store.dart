import 'dart:convert';
import 'dart:math';

import 'package:shared_preferences/shared_preferences.dart';

import 'atlas_api.dart';

class AtlasStore {
  late final _storage = SharedPreferencesAsync();

  static String makeKey() {
    final random = Random.secure();
    return List.generate(
      16,
      (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0'),
    ).join();
  }

  Future<String> deviceId() async {
    const key = 'atlas-device';
    final existing = await _storage.getString(key);
    if (existing != null) return existing;
    final id = makeKey();
    await _storage.setString(key, id);
    return id;
  }

  Future<Json?> read(String key) async {
    final value = await _storage.getString(key);
    return value == null ? null : jsonDecode(value) as Json;
  }

  Future<void> write(String key, Json state) =>
      _storage.setString(key, jsonEncode(state));

  Future<void> clear(String key) => _storage.remove(key);
}
