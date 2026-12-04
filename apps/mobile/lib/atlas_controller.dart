import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';

import 'atlas_api.dart';
import 'atlas_store.dart';
import 'config.dart';
import 'native_capture.dart';

class AtlasController extends ChangeNotifier {
  AtlasController({
    required this.api,
    required this.store,
    this.native = const NativeCapture(),
  });

  final AtlasApi api;
  final AtlasStore store;
  final NativeCapture native;

  String? _token;
  Json? player;
  Json? pilot;
  Json? walk;
  Json? _start;
  List<Json> cells = [];
  List<Json> features = [];
  List<Json> _queue = [];
  List<Json> _lastUpload = [];
  Json? _trace;
  String? _cursor;
  String? _key;
  String? _deviceId;
  String? _pendingWithdrawal;
  bool _needsEpochRefresh = false;
  String? notice;
  bool busy = false;
  bool simulateOffline = false;
  bool connectionLost = false;
  bool _disposed = false;
  bool _foreground = true;
  Timer? _timer;

  bool get signedIn => player != null && pilot != null;
  bool get isFixture => fixtureEnabled;
  bool get offline => simulateOffline || connectionLost;
  int get pending =>
      isFixture ? _queue.length : (walk?['pending'] as int? ?? 0);
  String get state => walk?['state'] as String? ?? 'idle';
  bool get hasWalk => walk != null && walk?['closed'] != true;
  bool get canReplay =>
      hasWalk &&
      state == 'recording' &&
      _trace != null &&
      fixtureNext <= fixtureLength;
  bool get canRetry =>
      walk != null && _lastUpload.isNotEmpty && !simulateOffline;
  int get fixtureNext => walk?['nextSeq'] as int? ?? 1;
  int get fixtureLength => (_trace?['walk'] as List?)?.length ?? 0;
  int get fixtureFirstReveal => _trace?['firstRevealSeq'] as int? ?? 4;
  int get confirmedThisWalk => walk == null
      ? 0
      : math.max(0, cells.length - (walk!['initialCount'] as int? ?? 0));
  String get _pilotId => pilot!['id'] as String;
  String get _deferredStopKey => 'atlas-deferred-stop|${player!['playerId']}';
  Map<String, String> get _bboxQuery => {
    'pilot': _pilotId,
    'bbox': (pilot!['bbox'] as List).join(','),
  };

  @override
  void notifyListeners() {
    if (!_disposed) super.notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    super.dispose();
  }

  void foreground(bool active) {
    _foreground = active;
    if (active && signedIn && !simulateOffline) unawaited(_run(_reconcile));
  }

  void showNotice(String? message) {
    notice = message;
    notifyListeners();
  }

  Future<void> _run(Future<void> Function() callback) async {
    if (busy || _disposed) return;
    busy = true;
    notice = null;
    notifyListeners();
    try {
      await callback();
    } on AtlasRequestFailure catch (error) {
      notice = error.message;
      if (signedIn && error.code == 'consent_changed') {
        try {
          await _handleConsentChange();
        } catch (_) {
          connectionLost = true;
        }
      }
      if (error.status >= 500 || error.status == 429) connectionLost = true;
    } catch (error) {
      if (signedIn) connectionLost = true;
      notice = 'The atlas could not complete that action. Try again.';
    } finally {
      busy = false;
      notifyListeners();
    }
  }

  Future<void> attach(String token) => _run(() async {
    final profile = await api.get(token, 'me');
    final pilots = objects((await api.get(token, 'pilots'))['pilots']);
    if (pilots.isEmpty) throw StateError('No exploration district.');
    _token = token;
    player = profile;
    pilot = pilots.first;
    _deviceId = await store.deviceId();
    _key = [
      'atlas-v1',
      profile['playerId'],
      _pilotId,
      pilot!['styleVersion'],
      _bboxQuery['bbox'],
    ].join('|');
    final saved = await store.read(_key!);
    cells = objects(saved?['cells']);
    features = objects(saved?['features']);
    _cursor = saved?['cursor'] as String?;
    walk = saved?['walk'] as Json?;
    _start = saved?['start'] as Json?;
    _queue = objects(saved?['queue']);
    _lastUpload = objects(saved?['lastUpload']);
    _pendingWithdrawal = saved?['pendingWithdrawal'] as String?;
    final deferredStop = await store.read(_deferredStopKey);
    if (deferredStop != null) {
      if (deferredStop['consentEpoch'] == profile['consentEpoch']) {
        _pendingWithdrawal = deferredStop['key'] as String;
      } else {
        await store.clear(_deferredStopKey);
      }
    }
    if (hasWalk && walk!['consentEpoch'] != profile['consentEpoch']) {
      if (!isFixture) await native.command('discard', walk!);
      _queue = [];
      _lastUpload = [];
      walk!['closed'] = true;
      walk!['state'] = 'permissionRevoked';
      await _save();
    }
    _timer?.cancel();
    _timer = Timer.periodic(
      const Duration(seconds: 5),
      (_) => unawaited(poll()),
    );
    if (isFixture) await _loadTrace();
    await _reconcile();
  });

  Future<void> _loadTrace() async {
    if (_trace == null && isFixture && !simulateOffline) {
      _trace = await api.get(_token!, 'fixtures/walks');
    }
  }

  Future<void> _save() => store.write(_key!, {
    'cells': cells,
    'features': features,
    'cursor': _cursor,
    'walk': walk,
    'start': _start,
    'queue': _queue,
    'lastUpload': _lastUpload,
    'pendingWithdrawal': _pendingWithdrawal,
  });

  Future<void> _refreshAtlas({bool reset = false}) async {
    var cursor = reset ? null : _cursor;
    var visible = <String, Json>{
      for (final cell in cells) cell['cellId'] as String: cell,
    };
    if (cursor != null) {
      try {
        Json delta;
        do {
          delta = await api.get(_token!, 'exploration/changes', {
            'cursor': cursor!,
          });
          for (final cell in objects(delta['cells'])) {
            if (cell['pilotId'] != null && cell['pilotId'] != _pilotId) {
              continue;
            }
            final id = cell['cellId'] as String;
            if (cell['removed'] == true) {
              visible.remove(id);
            } else {
              visible[id] = cell;
            }
          }
          cursor = delta['cursor'] as String;
        } while (delta['hasMore'] == true);
      } on AtlasRequestFailure catch (error) {
        if (error.status != 410 &&
            error.code.toLowerCase() != 'cursor_expired') {
          rethrow;
        }
        cursor = null;
      }
    }
    if (cursor == null) {
      visible = {};
      String? page;
      do {
        final snapshot = await api.get(_token!, 'exploration/cells', {
          ..._bboxQuery,
          'pageToken': ?page,
        });
        for (final cell in objects(snapshot['cells'])) {
          visible[cell['cellId'] as String] = cell;
        }
        cursor = snapshot['cursor'] as String;
        page = snapshot['nextPageToken'] as String?;
      } while (page != null);
    }
    final geography = await api.get(_token!, 'map/features', {
      ..._bboxQuery,
      'zoom': '16',
    });
    cells = visible.values.toList();
    features = objects(geography['features']);
    _cursor = cursor;
    connectionLost = false;
    await _save();
  }

  Future<void> _reconcile() async {
    if (simulateOffline) return;
    connectionLost = false;
    if (_pendingWithdrawal != null) await _completeWithdrawal();
    if (_needsEpochRefresh) await _refreshEpoch();
    if (isFixture) await _loadTrace();
    var refreshed = false;
    if (hasWalk) {
      if (!isFixture) await _readNative();
      if (hasWalk) refreshed = await _upload();
      if (hasWalk) await _finishWhenDrained();
    }
    if (!refreshed) await _refreshAtlas();
  }

  Future<void> poll() async {
    if (!_foreground || !signedIn || simulateOffline || busy) return;
    final walkNeedsSync =
        hasWalk && (!isFixture || pending > 0 || walk?['closing'] == true);
    if (connectionLost ||
        walkNeedsSync ||
        _pendingWithdrawal != null ||
        _needsEpochRefresh) {
      await _run(_reconcile);
    }
  }

  Future<void> start({required bool screenOff}) => _run(() async {
    if (hasWalk) return;
    if (simulateOffline) {
      notice = 'Reconnect to start a walk.';
      return;
    }
    if (kIsWeb && !isFixture) {
      notice = 'Use the iOS or Android app to record a walk.';
      return;
    }
    if (_pendingWithdrawal != null) await _completeWithdrawal();
    if (_needsEpochRefresh) await _refreshEpoch();
    if (isFixture) await _loadTrace();
    _start ??= {'key': AtlasStore.makeKey(), 'screenOff': screenOff};
    await _save();
    Json lease;
    try {
      lease = await api.post(_token!, 'walks', {
        'pilotId': _pilotId,
        'deviceId': _deviceId!,
        'consentEpoch': player!['consentEpoch'],
        'source': isFixture ? 'fixture' : 'native',
      }, idempotencyKey: _start!['key'] as String);
    } on AtlasRequestFailure catch (error) {
      if (error.status < 500 && error.status != 429) {
        _start = null;
        await _save();
      }
      rethrow;
    }
    final enableScreenOff = _start!['screenOff'] == true;
    walk = {
      ...lease,
      'accountId': player!['playerId'],
      'state': isFixture ? 'recording' : 'requestingPermission',
      'nextSeq': 1,
      'lastSequence': 0,
      'pending': 0,
      'initialCount': cells.length,
      'screenOff': enableScreenOff,
    };
    connectionLost = false;
    _start = null;
    _queue = [];
    _lastUpload = [];
    await _save();
    if (!isFixture) {
      final status = await native.start(walk!, screenOff: enableScreenOff);
      walk!.addAll(status);
      await _save();
    }
  });

  Future<void> stepFixture() => _run(() async {
    if (!canReplay || !isFixture) return;
    final samples = objects(_trace!['walk']);
    final lastSeq = fixtureNext <= fixtureFirstReveal
        ? fixtureFirstReveal
        : samples.length;
    final started = DateTime.parse(walk!['startedAt'] as String).toUtc();
    for (var seq = fixtureNext; seq <= lastSeq; seq++) {
      final sample = samples[seq - 1];
      _queue.add({
        ...sample,
        'seq': seq,
        'capturedAt': started
            .add(Duration(milliseconds: sample['elapsedMs'] as int))
            .toIso8601String(),
        'source': 'fixture',
      });
    }
    walk!['nextSeq'] = lastSeq + 1;
    walk!['lastSequence'] = lastSeq;
    await _save();
    if (!offline) await _upload();
  });

  Future<void> toggleOffline() => _run(() async {
    simulateOffline = !simulateOffline;
    if (!simulateOffline) await _reconcile();
  });

  Future<void> reconnect() => _run(() async {
    simulateOffline = false;
    await _reconcile();
  });

  Future<void> _readNative() async {
    final lease = walk!;
    final status = await native.command('status', lease);
    final previous = state;
    lease.addAll(status);
    if (status['state'] == 'idle') lease['state'] = 'interrupted';
    if (previous == 'permissionRevoked' || state == 'permissionRevoked') {
      await _withdraw();
      return;
    }
    if ({
      'paused',
      'ended',
      'permissionDenied',
      'precisionRequired',
      'interrupted',
      'expired',
      'queueFull',
      'storageError',
    }.contains(state)) {
      lease['closing'] = true;
    }
    await _save();
  }

  Future<bool> _upload() async {
    final lease = walk!;
    final samples = isFixture
        ? _queue.take(100).toList()
        : await native.peek(lease);
    if (samples.isEmpty) return false;
    Json receipt;
    try {
      receipt = await _sendBatch(samples);
    } on AtlasRequestFailure catch (error) {
      if (error.code == 'walk_expired') {
        await _discardLocal();
        lease['closed'] = true;
        lease['state'] = 'expired';
        await _save();
      }
      rethrow;
    }
    final watermark = receipt['watermark'] as int;
    if (isFixture) {
      _lastUpload = samples;
      _queue.removeWhere((sample) => (sample['seq'] as int) <= watermark);
    } else {
      final status = await native.command('ack', lease, {
        'watermark': watermark,
      });
      lease.addAll(status);
    }
    await _save();
    if (objects(receipt['discoveries']).isNotEmpty) {
      notice = cells.isEmpty
          ? 'Your first cell is revealed.'
          : 'Your atlas has new discoveries.';
    }
    await _refreshAtlas();
    return true;
  }

  Future<Json> _sendBatch(List<Json> samples) =>
      api.post(_token!, 'walks/${walk!['sessionId']}/samples:batch', {
        'schemaVersion': 1,
        'deviceId': walk!['deviceId'],
        'consentEpoch': walk!['consentEpoch'],
        'samples': samples,
      });

  Future<void> retryUpload() => _run(() async {
    if (!canRetry || !isFixture) return;
    final receipt = await _sendBatch(_lastUpload);
    await _refreshAtlas();
    final repeated = objects(receipt['results'])
        .where((result) => result['status'] == 'already_processed')
        .length;
    notice = repeated == _lastUpload.length
        ? '$repeated samples already processed. Your discoveries are unchanged.'
        : 'Replay confirmed. Your discoveries are up to date.';
  });

  Future<void> stop({bool pause = false}) => _run(() async {
    if (!hasWalk) return;
    final lease = walk!;
    if (!isFixture) {
      lease.addAll(await native.command(pause ? 'pause' : 'end', lease));
    }
    lease['state'] = pause ? 'paused' : 'ended';
    lease['closing'] = true;
    await _save();
    if (!offline) {
      await _upload();
      await _finishWhenDrained();
    }
  });

  Future<void> _finishWhenDrained() async {
    final lease = walk!;
    if (lease['closing'] != true || pending != 0) return;
    lease['endKey'] ??= AtlasStore.makeKey();
    await _save();
    await api.post(_token!, 'walks/${lease['sessionId']}/end', {
      'deviceId': lease['deviceId'],
      'consentEpoch': lease['consentEpoch'],
      'lastSeq': lease['lastSequence'] ?? 0,
    }, idempotencyKey: lease['endKey'] as String);
    lease['closed'] = true;
    if (!isFixture) await native.command('discard', lease);
    await _save();
  }

  Future<void> _discardLocal() async {
    if (!isFixture && !kIsWeb) await native.command('discard', walk ?? {});
    _queue = [];
    _lastUpload = [];
    if (walk != null) walk!['pending'] = 0;
  }

  Future<void> _refreshEpoch() async {
    player = await api.get(_token!, 'me');
    _needsEpochRefresh = false;
  }

  Future<void> _handleConsentChange() async {
    _needsEpochRefresh = true;
    await _discardLocal();
    if (walk != null) {
      walk!['state'] = 'permissionRevoked';
      walk!['closed'] = true;
    }
    _start = null;
    await _save();
    await _refreshEpoch();
  }

  Future<void> _withdraw() async {
    await _discardLocal();
    if (walk != null) {
      walk!['state'] = 'permissionRevoked';
      walk!['closed'] = true;
    }
    _pendingWithdrawal ??= AtlasStore.makeKey();
    await _save();
    if (!offline) await _completeWithdrawal();
  }

  Future<void> _completeWithdrawal() async {
    final response = await api.post(
      _token!,
      'privacy/location:withdraw',
      {},
      idempotencyKey: _pendingWithdrawal,
    );
    player!['consentEpoch'] = response['consentEpoch'];
    _pendingWithdrawal = null;
    _start = null;
    await _save();
    await store.clear(_deferredStopKey);
  }

  Future<void> withdraw() => _run(_withdraw);

  Future<void> reload() => _run(() async {
    await _refreshAtlas(reset: true);
    notice = 'Your map was restored from the server.';
  });

  Future<void> signOut() => _run(() async {
    if (!signedIn) return;
    final hasCaptureToStop =
        hasWalk || _start != null || _pendingWithdrawal != null;
    await _discardLocal();
    if (hasCaptureToStop) {
      _pendingWithdrawal ??= AtlasStore.makeKey();
      await store.write(_deferredStopKey, {
        'consentEpoch': player!['consentEpoch'],
        'key': _pendingWithdrawal,
      });
      if (!offline) {
        try {
          final profile = await api.get(_token!, 'me');
          if (profile['consentEpoch'] == player!['consentEpoch']) {
            await _completeWithdrawal();
          } else {
            await store.clear(_deferredStopKey);
          }
        } catch (_) {
          // The same account will finish withdrawal on its next online sign-in.
        }
      }
    }
    await store.clear(_key!);
    _timer?.cancel();
    _token = null;
    _key = null;
    _cursor = null;
    _trace = null;
    _pendingWithdrawal = null;
    _needsEpochRefresh = false;
    player = null;
    pilot = null;
    walk = null;
    _start = null;
    cells = [];
    features = [];
    simulateOffline = false;
    connectionLost = false;
  });
}
