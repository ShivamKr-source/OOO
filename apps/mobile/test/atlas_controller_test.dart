import 'dart:convert';

import 'package:field_atlas/atlas_api.dart';
import 'package:field_atlas/atlas_controller.dart';
import 'package:field_atlas/atlas_store.dart';
import 'package:field_atlas/config.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class MemoryStore extends AtlasStore {
  final states = <String, Json>{};

  @override
  Future<String> deviceId() async => 'device-for-tests';

  @override
  Future<Json?> read(String key) async => states[key];

  @override
  Future<void> write(String key, Json state) async {
    states[key] = jsonDecode(jsonEncode(state)) as Json;
  }

  @override
  Future<void> clear(String key) async {
    states.remove(key);
  }
}

void main() {
  test(
    'durable offline queue and exact replay stay scoped to a player',
    () async {
      final stores = MemoryStore();
      final serverCells = {'ada': <Json>[], 'rowan': <Json>[]};
      final bodies = <String>[];
      var lostAcknowledgement = false;
      var adaEpoch = 0;
      var withdrawals = 0;

      final client = MockClient((request) async {
        final actor = request.headers['Authorization']!.split(' ').last;
        final cells = serverCells[actor]!;
        final epoch = actor == 'ada' ? adaEpoch : 0;
        if (request.method == 'POST' &&
            request.url.path.startsWith('/v1/walks')) {
          final body = jsonDecode(request.body) as Json;
          if (body['consentEpoch'] != epoch) {
            return http.Response(
              jsonEncode({
                'code': 'consent_changed',
                'message': 'Location consent changed.',
              }),
              409,
            );
          }
        }
        Json response = {};
        switch (request.url.path) {
          case '/v1/me':
            response = {
              'playerId': actor,
              'displayName': actor,
              'consentEpoch': epoch,
            };
          case '/v1/pilots':
            response = {
              'pilots': [
                {
                  'id': 'willowmere',
                  'name': 'Willowmere',
                  'bbox': [0, 0, 1, 1],
                  'styleVersion': 'fixture-v1',
                },
              ],
            };
          case '/v1/fixtures/walks':
            response = {
              'firstRevealSeq': 4,
              'walk': [
                for (var i = 1; i <= 6; i++)
                  {
                    'elapsedMs': i * 1000,
                    'lat': .5,
                    'lng': .5,
                    'horizontalAccuracyM': 8,
                  },
              ],
            };
          case '/v1/exploration/cells':
          case '/v1/exploration/changes':
            response = {'cells': cells, 'cursor': 'cursor-for-$actor'};
          case '/v1/map/features':
            response = {'features': []};
          case '/v1/walks':
            response = {
              'sessionId': 'session-for-$actor',
              'pilotId': 'willowmere',
              'deviceId': 'device-for-tests',
              'consentEpoch': epoch,
              'startedAt': '2026-12-02T09:00:00.000Z',
            };
          case '/v1/walks/session-for-ada/samples:batch':
            bodies.add(request.body);
            final samples = objects(
              (jsonDecode(request.body) as Json)['samples'],
            );
            final watermark = samples.last['seq'] as int;
            final cellId = watermark == 4 ? 'cell-one' : 'cell-two';
            final repeated = cells.any((cell) => cell['cellId'] == cellId);
            if (!repeated) cells.add({'cellId': cellId});
            if (watermark == 6 && !lostAcknowledgement) {
              lostAcknowledgement = true;
              throw http.ClientException('Response lost after commit');
            }
            response = {
              'watermark': watermark,
              'discoveries': [
                if (!repeated) {'cellId': cellId},
              ],
              'results': [
                for (final sample in samples)
                  {
                    'seq': sample['seq'],
                    'status': repeated ? 'already_processed' : 'confirmed',
                  },
              ],
            };
          case '/v1/walks/session-for-ada/end':
            break;
          case '/v1/privacy/location:withdraw':
            expect(actor, 'ada');
            withdrawals++;
            response = {'consentEpoch': ++adaEpoch};
          default:
            fail('Unexpected HTTP request ${request.url}');
        }
        return http.Response(jsonEncode(response), 200);
      });

      final api = AtlasApi('http://localhost:3000', client);
      final first = AtlasController(api: api, store: stores);
      addTearDown(first.dispose);
      await first.attach('ada');
      expect(first.cells, isEmpty);
      await first.start(screenOff: false);
      await first.stepFixture();
      expect(first.cells.single['cellId'], 'cell-one');
      await first.toggleOffline();
      await first.stepFixture();
      expect(first.pending, 2);
      expect(first.cells.single['cellId'], 'cell-one');
      expect(bodies, hasLength(1));
      await first.reconnect();
      expect(first.pending, 2);
      expect(first.offline, isTrue);
      expect(serverCells['ada'], hasLength(2));

      final restored = AtlasController(api: api, store: stores);
      addTearDown(restored.dispose);
      await restored.attach('ada');
      expect(restored.pending, 0);
      expect(restored.cells, hasLength(2));
      expect(bodies[1], bodies[2]);
      await restored.retryUpload();
      expect(bodies[2], bodies[3]);
      expect(restored.cells, hasLength(2));

      await restored.stop();
      await restored.signOut();
      expect(stores.states, isEmpty);
      await restored.attach('rowan');
      expect(restored.cells, isEmpty);
      expect(restored.features, isEmpty);
      expect(restored.pending, 0);
      await restored.signOut();
      await restored.attach('ada');
      expect(restored.cells, hasLength(2));

      await restored.start(screenOff: false);
      await restored.toggleOffline();
      await restored.stepFixture();
      expect(restored.pending, 4);
      adaEpoch++;
      await restored.reconnect();
      expect(restored.pending, 0);
      expect(restored.state, 'permissionRevoked');
      expect(restored.hasWalk, isFalse);
      expect(restored.player!['consentEpoch'], 1);

      await restored.start(screenOff: false);
      expect(restored.walk!['consentEpoch'], 1);
      adaEpoch++;
      await restored.stop();
      expect(restored.state, 'permissionRevoked');
      expect(restored.hasWalk, isFalse);
      expect(restored.player!['consentEpoch'], 2);
      expect(withdrawals, 0);

      await restored.start(screenOff: false);
      await restored.toggleOffline();
      await restored.stepFixture();
      await restored.signOut();
      expect(stores.states.keys.single, 'atlas-deferred-stop|ada');
      expect(stores.states.values.single.keys, ['consentEpoch', 'key']);
      await restored.attach('rowan');
      expect(restored.cells, isEmpty);
      expect(withdrawals, 0);
      await restored.signOut();
      await restored.attach('ada');
      expect(restored.cells, hasLength(2));
      expect(restored.player!['consentEpoch'], 3);
      expect(withdrawals, 1);
      expect(stores.states.containsKey('atlas-deferred-stop|ada'), isFalse);
    },
    skip: !fixtureEnabled,
  );
}
