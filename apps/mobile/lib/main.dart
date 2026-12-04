import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:http/http.dart' as http;

import 'atlas_api.dart';
import 'atlas_controller.dart';
import 'atlas_map.dart';
import 'atlas_store.dart';
import 'auth_native.dart' if (dart.library.js_interop) 'auth_web.dart';
import 'config.dart';

const _parchment = Color(0xfff2eee1);
const _ink = Color(0xff202e29);
const _muted = Color(0xff53665c);
const _moss = Color(0xff315a46);
const _slate = Color(0xff192528);

void main() => runApp(const FieldAtlas());

class FieldAtlas extends StatefulWidget {
  const FieldAtlas({super.key});

  @override
  State<FieldAtlas> createState() => _FieldAtlasState();
}

class _FieldAtlasState extends State<FieldAtlas> with WidgetsBindingObserver {
  final _client = http.Client();
  late final _atlas = AtlasController(
    api: AtlasApi(apiOrigin, _client),
    store: AtlasStore(),
  );
  late final _identity = HostedSignIn(
    issuer: oidcIssuer,
    clientId: hostedClientId,
  );
  bool _signingIn = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_signIn(restore: true));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _atlas.dispose();
    _client.close();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) =>
      _atlas.foreground(state == AppLifecycleState.resumed);

  Future<void> _signIn({bool restore = false}) async {
    if (_signingIn) return;
    setState(() => _signingIn = true);
    try {
      final token = await (restore ? _identity.restore() : _identity.signIn());
      if (token != null) await _atlas.attach(token);
    } catch (error) {
      _atlas.showNotice(
        error is StateError
            ? error.message
            : 'Sign-in could not be completed. Try again.',
      );
    } finally {
      if (mounted) setState(() => _signingIn = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = ColorScheme.fromSeed(seedColor: _moss).copyWith(
      primary: _moss,
      onPrimary: _parchment,
      surface: _parchment,
      onSurface: _ink,
      onSurfaceVariant: _muted,
    );
    return MaterialApp(
      title: 'Field Atlas',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: scheme,
        scaffoldBackgroundColor: _slate,
        filledButtonTheme: FilledButtonThemeData(
          style: FilledButton.styleFrom(
            minimumSize: const Size(0, 48),
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
            ),
          ),
        ),
        outlinedButtonTheme: OutlinedButtonThemeData(
          style: OutlinedButton.styleFrom(
            minimumSize: const Size(0, 48),
            foregroundColor: _moss,
            side: const BorderSide(color: Color(0xffa5ae9f)),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
            ),
          ),
        ),
      ),
      home: ListenableBuilder(
        listenable: _atlas,
        builder: (context, _) => _atlas.signedIn
            ? _Explore(atlas: _atlas)
            : _Welcome(
                signingIn: _signingIn,
                notice: _atlas.notice,
                signIn: () => _signIn(),
              ),
      ),
    );
  }
}

class _Welcome extends StatelessWidget {
  const _Welcome({
    required this.signingIn,
    required this.notice,
    required this.signIn,
  });

  final bool signingIn;
  final String? notice;
  final VoidCallback signIn;

  @override
  Widget build(BuildContext context) => Scaffold(
    body: Stack(
      fit: StackFit.expand,
      children: [
        const FixtureRenderer().build(
          const AtlasMapData(
            bounds: [0, 0, 1, 1],
            cells: [],
            features: [],
            offset: Offset.zero,
          ),
        ),
        SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(24),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 410),
                child: _Card(
                  padding: const EdgeInsets.all(32),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const _Mark(color: _moss, size: 37),
                      const SizedBox(height: 21),
                      const Text(
                        'Field Atlas',
                        style: TextStyle(
                          fontFamily: 'Georgia',
                          fontSize: 49,
                          height: 1,
                          letterSpacing: -2.5,
                          color: _ink,
                        ),
                      ),
                      const SizedBox(height: 14),
                      const Text(
                        'A private atlas of the places you discover on foot.',
                        style: TextStyle(
                          color: _muted,
                          fontSize: 16,
                          height: 1.45,
                        ),
                      ),
                      const SizedBox(height: 25),
                      SizedBox(
                        width: double.infinity,
                        child: FilledButton.icon(
                          onPressed: signingIn ? null : signIn,
                          icon: const Icon(Icons.arrow_forward, size: 19),
                          label: Text(signingIn ? 'Signing in…' : 'Sign in'),
                        ),
                      ),
                      if (notice != null) ...[
                        const SizedBox(height: 12),
                        _Notice(notice!),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    ),
  );
}

class _Mark extends StatelessWidget {
  const _Mark({required this.color, this.size = 25});
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) => Icon(
    Icons.hexagon_outlined,
    color: color,
    size: size,
    semanticLabel: 'Field Atlas',
  );
}

class _Explore extends StatefulWidget {
  const _Explore({required this.atlas});
  final AtlasController atlas;

  @override
  State<_Explore> createState() => _ExploreState();
}

class _ExploreState extends State<_Explore> {
  bool _screenOff = false;
  AtlasController get atlas => widget.atlas;

  Future<void> _settings() => showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    showDragHandle: true,
    constraints: const BoxConstraints(maxWidth: 560),
    builder: (context) => ListenableBuilder(
      listenable: atlas,
      builder: (context, _) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.fromLTRB(24, 0, 24, 24),
          children: [
            const Text(
              'Account',
              style: TextStyle(
                fontFamily: 'Georgia',
                fontSize: 31,
                color: _ink,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              atlas.player?['displayName'] as String? ?? '',
              style: const TextStyle(color: _muted, fontSize: 16),
            ),
            const SizedBox(height: 15),
            if (!atlas.isFixture)
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Allow screen-off recording'),
                subtitle: const Text('Applies to the next walk.'),
                value: _screenOff,
                onChanged: atlas.hasWalk
                    ? null
                    : (value) {
                        setState(() => _screenOff = value);
                        Navigator.pop(context);
                      },
              ),
            ListTile(
              leading: const Icon(Icons.cloud_download_outlined),
              title: const Text('Reload map from server'),
              onTap: atlas.busy || atlas.offline
                  ? null
                  : () {
                      Navigator.pop(context);
                      unawaited(atlas.reload());
                    },
            ),
            ListTile(
              leading: const Icon(Icons.location_disabled),
              title: Text(
                atlas.isFixture
                    ? 'Simulate permission withdrawal'
                    : 'Withdraw location consent',
              ),
              subtitle: const Text(
                'Stops recording and discards unsynced fixes.',
              ),
              onTap: atlas.busy
                  ? null
                  : () {
                      Navigator.pop(context);
                      unawaited(atlas.withdraw());
                    },
            ),
            ListTile(
              leading: const Icon(Icons.logout),
              title: const Text('Sign out'),
              onTap: atlas.busy
                  ? null
                  : () {
                      Navigator.pop(context);
                      unawaited(atlas.signOut());
                    },
            ),
            if (atlas.isFixture)
              const Padding(
                padding: EdgeInsets.only(top: 12),
                child: Text(
                  'Map imagery generated for the Willowmere fixture district.',
                  style: TextStyle(color: _muted, fontSize: 12),
                ),
              ),
          ],
        ),
      ),
    ),
  );

  Future<void> _start() async {
    if (!atlas.isFixture) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text('Record a walk'),
          content: Text(
            _screenOff
                ? 'Precise locations reveal your private map during this walk. '
                      'Recording can continue with the screen locked. You can stop anytime.'
                : 'Precise locations reveal your private map during this walk. '
                      'Keep Field Atlas visible while you walk.',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: const Text('Continue'),
            ),
          ],
        ),
      );
      if (confirmed != true) return;
    }
    await atlas.start(screenOff: _screenOff);
  }

  @override
  Widget build(BuildContext context) {
    final bounds = (atlas.pilot!['bbox'] as List)
        .map((value) => (value as num).toDouble())
        .toList();
    return Scaffold(
      body: SafeArea(
        bottom: false,
        child: Column(
          children: [
            _Header(
              settings: _settings,
              account: atlas.player!['displayName'] as String,
            ),
            Expanded(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final map = AtlasViewport(
                    key: ValueKey(atlas.player!['playerId']),
                    bounds: bounds,
                    cells: atlas.cells,
                    features: atlas.features,
                  );
                  final panel = _WalkPanel(atlas: atlas, start: _start);
                  if (constraints.maxWidth >= 730) {
                    return Row(
                      children: [
                        Expanded(child: map),
                        SizedBox(
                          width: 355,
                          child: ColoredBox(
                            color: _parchment,
                            child: SafeArea(
                              top: false,
                              child: SingleChildScrollView(
                                padding: const EdgeInsets.fromLTRB(
                                  25,
                                  35,
                                  25,
                                  24,
                                ),
                                child: panel,
                              ),
                            ),
                          ),
                        ),
                      ],
                    );
                  }
                  final panelHeight = constraints.maxHeight * .51;
                  return Column(
                    children: [
                      Expanded(child: map),
                      ConstrainedBox(
                        constraints: BoxConstraints(maxHeight: panelHeight),
                        child: ColoredBox(
                          color: _parchment,
                          child: SafeArea(
                            top: false,
                            child: SingleChildScrollView(
                              padding: const EdgeInsets.fromLTRB(
                                20,
                                17,
                                20,
                                16,
                              ),
                              child: panel,
                            ),
                          ),
                        ),
                      ),
                    ],
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.settings, required this.account});
  final VoidCallback settings;
  final String account;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: const BoxDecoration(
      color: _slate,
      border: Border(bottom: BorderSide(color: Color(0xff3c4b4b))),
    ),
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 17, vertical: 7),
      child: Row(
        children: [
          const ExcludeSemantics(child: _Mark(color: Color(0xffd3dec0))),
          const SizedBox(width: 7),
          const Text(
            'Field Atlas',
            style: TextStyle(
              fontFamily: 'Georgia',
              fontSize: 21,
              color: _parchment,
            ),
          ),
          const Spacer(),
          const SizedBox(width: 10),
          ConstrainedBox(
            constraints: BoxConstraints(
              maxWidth: MediaQuery.sizeOf(context).width * .47,
            ),
            child: TextButton.icon(
              onPressed: settings,
              style: TextButton.styleFrom(
                foregroundColor: _parchment,
                minimumSize: const Size(48, 48),
              ),
              icon: const Icon(Icons.account_circle_outlined, size: 20),
              label: Text(
                account,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ),
        ],
      ),
    ),
  );
}

class _WalkPanel extends StatelessWidget {
  const _WalkPanel({required this.atlas, required this.start});
  final AtlasController atlas;
  final VoidCallback start;

  String get _status => switch (atlas.state) {
    'recording' =>
      atlas.walk?['screenOff'] == true ? 'Screen-off recording' : 'Recording',
    'requestingPermission' => 'Waiting for permission',
    'findingFix' => 'Finding a fix',
    'weakSignal' => 'Weak GPS signal',
    'paused' => 'Walk paused',
    'ended' => 'Walk ended',
    'permissionDenied' => 'Location permission denied',
    'precisionRequired' => 'Precise location required',
    'permissionRevoked' => 'Location permission withdrawn',
    'interrupted' => 'Walk interrupted',
    'expired' => 'Walk lease expired',
    'queueFull' => 'Recording paused · queue full',
    'storageError' => 'Capture storage unavailable',
    _ => 'Ready to explore',
  };

  @override
  Widget build(BuildContext context) {
    final count = atlas.cells.length;
    final pending = atlas.pending;
    final ready = !atlas.busy;
    final wide = MediaQuery.sizeOf(context).width >= 730;
    final primary = atlas.hasWalk
        ? null
        : FilledButton.icon(
            onPressed: ready && !atlas.offline ? start : null,
            icon: const Icon(Icons.directions_walk, size: 20),
            label: Text(atlas.state == 'paused' ? 'Resume walk' : 'Start walk'),
          );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          atlas.pilot!['name'] as String,
          style: TextStyle(
            fontFamily: 'Georgia',
            letterSpacing: -1.1,
            fontSize: wide ? 34 : 27,
            height: 1.05,
            color: _ink,
          ),
        ),
        const SizedBox(height: 8),
        Text(
          '$count ${count == 1 ? 'cell' : 'cells'} revealed',
          style: const TextStyle(color: _muted, fontSize: 15),
        ),
        const SizedBox(height: 13),
        const Divider(height: 1, color: Color(0xffcdd3c1)),
        const SizedBox(height: 12),
        Semantics(
          liveRegion: true,
          child: Row(
            children: [
              Icon(
                atlas.offline ? Icons.cloud_off_outlined : Icons.circle,
                size: atlas.offline ? 18 : 8,
                color: atlas.offline ? const Color(0xff8e4a25) : _moss,
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  atlas.offline
                      ? 'Offline · $pending pending'
                      : pending > 0
                      ? 'Syncing · $pending pending'
                      : _status,
                  style: const TextStyle(
                    color: _ink,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
        ),
        if (atlas.busy && wide) const SizedBox(height: 3),
        if (atlas.busy && wide) const LinearProgressIndicator(minHeight: 2),
        if (atlas.offline && atlas.state != 'idle') ...[
          const SizedBox(height: 5),
          Text(_status, style: const TextStyle(color: _muted)),
        ],
        if (atlas.state == 'ended' || atlas.state == 'paused') ...[
          const SizedBox(height: 5),
          Text(
            '${atlas.confirmedThisWalk} new ${atlas.confirmedThisWalk == 1 ? 'cell' : 'cells'} confirmed · $pending pending',
            style: const TextStyle(color: _muted),
          ),
        ],
        const SizedBox(height: 13),
        ?primary,
        if (atlas.isFixture && atlas.canReplay) ...[
          FilledButton.icon(
            onPressed: ready ? atlas.stepFixture : null,
            icon: const Icon(Icons.route, size: 18),
            label: Text(
              atlas.fixtureNext <= atlas.fixtureFirstReveal
                  ? 'Replay first steps'
                  : 'Replay remaining steps',
            ),
          ),
          const SizedBox(height: 8),
        ],
        if (atlas.hasWalk && atlas.walk?['closing'] != true)
          Row(
            children: [
              Expanded(
                child: OutlinedButton(
                  onPressed: ready ? () => atlas.stop(pause: true) : null,
                  child: const Text('Pause'),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: OutlinedButton(
                  onPressed: ready ? atlas.stop : null,
                  child: const Text('End walk'),
                ),
              ),
            ],
          ),
        if (atlas.offline) ...[
          const SizedBox(height: 8),
          OutlinedButton.icon(
            onPressed: ready ? atlas.reconnect : null,
            icon: const Icon(Icons.sync, size: 17),
            label: const Text('Reconnect & sync'),
          ),
        ] else if (fixtureEnabled && atlas.hasWalk) ...[
          const SizedBox(height: 8),
          OutlinedButton.icon(
            onPressed: ready ? atlas.toggleOffline : null,
            icon: const Icon(Icons.cloud_off_outlined, size: 17),
            label: const Text('Simulate offline'),
          ),
        ],
        if (atlas.canRetry && atlas.isFixture) ...[
          const SizedBox(height: 5),
          TextButton(
            onPressed: ready ? atlas.retryUpload : null,
            child: const Text('Retry last upload'),
          ),
        ],
        if (atlas.notice != null) ...[
          const SizedBox(height: 8),
          _Notice(atlas.notice!),
        ],
        const SizedBox(height: 13),
        Text(
          atlas.isFixture
              ? 'Fixture renderer · synthetic geography'
              : 'Atlas renderer',
          style: const TextStyle(fontSize: 12, color: _muted),
        ),
      ],
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice(this.message);
  final String message;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Text(message, style: const TextStyle(color: _moss, height: 1.4)),
  );
}

class _Card extends StatelessWidget {
  const _Card({required this.padding, required this.child});
  final EdgeInsets padding;
  final Widget child;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      color: _parchment,
      border: Border.all(color: const Color(0xffe3d8bb)),
      borderRadius: BorderRadius.circular(20),
      boxShadow: const [
        BoxShadow(
          color: Color(0x33000000),
          blurRadius: 40,
          offset: Offset(0, 11),
        ),
      ],
    ),
    child: Padding(padding: padding, child: child),
  );
}
