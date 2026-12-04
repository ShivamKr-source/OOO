import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';

import 'atlas_api.dart';

class AtlasMapData {
  const AtlasMapData({
    required this.bounds,
    required this.cells,
    required this.features,
    required this.offset,
    this.newCells = const {},
    this.revealOpacity = 1,
  });

  final List<double> bounds;
  final List<Json> cells;
  final List<Json> features;
  final Offset offset;
  final Set<String> newCells;
  final double revealOpacity;
}

// Discovery state comes from the API. A renderer receives only the confirmed
// cell boundaries and preclipped geography for the current bounded map.
abstract class AtlasRenderer {
  const AtlasRenderer();

  Widget build(AtlasMapData data);
}

class FixtureRenderer extends AtlasRenderer {
  const FixtureRenderer();

  @override
  Widget build(AtlasMapData data) =>
      CustomPaint(painter: _AtlasPainter(data), size: Size.infinite);
}

class _AtlasPainter extends CustomPainter {
  const _AtlasPainter(this.data);

  final AtlasMapData data;

  @override
  void paint(Canvas canvas, Size size) {
    final screen = Offset.zero & size;
    final fog = Paint()
      ..shader = const RadialGradient(
        center: Alignment(0, -.22),
        radius: .84,
        colors: [Color(0xff26383b), Color(0xff151f22)],
      ).createShader(screen);
    canvas.drawRect(screen, fog);

    final dot = Paint()..color = const Color(0x2e9da7a0);
    for (var x = 15.0; x < size.width; x += 22) {
      for (var y = 14.0; y < size.height; y += 22) {
        canvas.drawCircle(Offset(x, y), .72, dot);
      }
    }
    if (data.cells.isEmpty) return;

    if (data.revealOpacity < 1 && data.newCells.isNotEmpty) {
      final older = data.cells.where(
        (cell) => !data.newCells.contains(cell['cellId']),
      );
      _paintCells(canvas, size, older);
      final newer = data.cells.where(
        (cell) => data.newCells.contains(cell['cellId']),
      );
      canvas.saveLayer(
        screen,
        Paint()..color = Colors.white.withValues(alpha: data.revealOpacity),
      );
      _paintCells(canvas, size, newer);
      canvas.restore();
      return;
    }
    _paintCells(canvas, size, data.cells);
  }

  void _paintCells(Canvas canvas, Size size, Iterable<Json> cells) {
    final cellPaths = cells
        .map((cell) => _ring(cell['boundary'] as List, size))
        .toList();
    if (cellPaths.isEmpty) return;
    final revealed = Path();
    for (final path in cellPaths) {
      revealed.addPath(path, Offset.zero);
      canvas.drawPath(path, Paint()..color = const Color(0xff799886));
    }

    canvas.save();
    canvas.clipPath(revealed);
    for (final kind in ['park', 'water', 'pond', 'road', 'building', 'label']) {
      for (final feature in data.features) {
        final properties = feature['properties'] as Json?;
        final geometry = feature['geometry'] as Json?;
        if (geometry == null || properties?['kind'] != kind) continue;
        _drawFeature(canvas, geometry, kind, properties!, size);
      }
    }
    canvas.restore();

    final border = Paint()
      ..color = const Color(0xffd5d8aa)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.3
      ..strokeJoin = StrokeJoin.round;
    for (final path in cellPaths) {
      canvas.drawPath(path, border);
    }
  }

  Offset _project(List position, Size size) {
    final [west, south, east, north] = data.bounds;
    final h = (north - south).abs();
    final w =
        (east - west).abs() * math.cos((north + south) * math.pi / 360).abs();
    final scale = math.min(size.width / w, size.height / h) * .78;
    final x = ((position[0] as num) - (west + east) / 2) / (east - west);
    final y = ((north + south) / 2 - (position[1] as num)) / (north - south);
    return size.center(data.offset) + Offset(x * w * scale, y * h * scale);
  }

  Path _ring(List coordinates, Size size, {bool closed = true}) {
    final path = Path();
    for (var i = 0; i < coordinates.length; i++) {
      final point = _project(coordinates[i] as List, size);
      if (i == 0) {
        path.moveTo(point.dx, point.dy);
      } else {
        path.lineTo(point.dx, point.dy);
      }
    }
    if (closed) path.close();
    return path;
  }

  Path _polygon(List rings, Size size) {
    final path = Path()..fillType = PathFillType.evenOdd;
    for (final ring in rings) {
      path.addPath(_ring(ring as List, size), Offset.zero);
    }
    return path;
  }

  void _drawFeature(
    Canvas canvas,
    Json geometry,
    String kind,
    Json properties,
    Size size,
  ) {
    if (geometry['type'] == 'GeometryCollection') {
      for (final item in objects(geometry['geometries'])) {
        _drawFeature(canvas, item, kind, properties, size);
      }
      return;
    }
    final coordinates = geometry['coordinates'] as List?;
    if (coordinates == null || coordinates.isEmpty) return;
    final paths = switch (geometry['type']) {
      'Polygon' => [_polygon(coordinates, size)],
      'MultiPolygon' => [
        for (final polygon in coordinates) _polygon(polygon as List, size),
      ],
      'LineString' => [_ring(coordinates, size, closed: false)],
      'MultiLineString' => [
        for (final line in coordinates)
          _ring(line as List, size, closed: false),
      ],
      _ => <Path>[],
    };
    for (final path in paths) {
      switch (kind) {
        case 'park':
          canvas.drawPath(path, Paint()..color = const Color(0xff4e7656));
        case 'water':
        case 'pond':
          canvas.drawPath(path, Paint()..color = const Color(0xff467e84));
          canvas.drawPath(
            path,
            Paint()
              ..color = const Color(0xffaac9b2)
              ..style = PaintingStyle.stroke
              ..strokeWidth = 1.2,
          );
        case 'road':
          final isLine = (geometry['type'] as String).contains('LineString');
          canvas.drawPath(
            path,
            Paint()
              ..color = const Color(0xffd5c5a6)
              ..strokeCap = StrokeCap.round
              ..strokeWidth = 2.5
              ..style = isLine ? PaintingStyle.stroke : PaintingStyle.fill,
          );
        case 'building':
          final height = ((properties['height'] as num? ?? 9) * .32)
              .clamp(2.0, 9.0)
              .toDouble();
          canvas.drawPath(
            path.shift(Offset(height * .45, height * .3)),
            Paint()..color = const Color(0xff668071),
          );
          canvas.drawPath(path, Paint()..color = const Color(0xff806b51));
          canvas.drawPath(
            path.shift(Offset(0, -height)),
            Paint()..color = const Color(0xffead6ad),
          );
      }
    }
    if (geometry['type'] == 'Point' && kind == 'label') {
      final name = properties['name'] as String?;
      if (name == null) return;
      final label = TextPainter(
        text: TextSpan(
          text: name,
          style: const TextStyle(
            fontSize: 10,
            fontWeight: FontWeight.w700,
            color: Color(0xff1c4037),
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      final point = _project(coordinates, size);
      label.paint(canvas, point - Offset(label.width / 2, label.height / 2));
      label.dispose();
    }
  }

  @override
  bool shouldRepaint(_AtlasPainter oldDelegate) => data != oldDelegate.data;
}

class AtlasViewport extends StatefulWidget {
  const AtlasViewport({
    super.key,
    required this.bounds,
    required this.cells,
    required this.features,
    this.renderer = const FixtureRenderer(),
  });

  final List<double> bounds;
  final List<Json> cells;
  final List<Json> features;
  final AtlasRenderer renderer;

  @override
  State<AtlasViewport> createState() => _AtlasViewportState();
}

class _AtlasViewportState extends State<AtlasViewport>
    with SingleTickerProviderStateMixin {
  Offset _offset = Offset.zero;
  Set<String> _newCells = {};
  late final _dissolve = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 420),
    value: 1,
  );

  @override
  void didUpdateWidget(AtlasViewport oldWidget) {
    super.didUpdateWidget(oldWidget);
    final previous = oldWidget.cells
        .map((cell) => cell['cellId'] as String)
        .toSet();
    final current = widget.cells
        .map((cell) => cell['cellId'] as String)
        .toSet();
    final newCells = current.difference(previous);
    if (newCells.isEmpty) return;
    _newCells = newCells;
    if (MediaQuery.disableAnimationsOf(context)) {
      _dissolve.value = 1;
    } else {
      _dissolve.forward(from: 0);
    }
    if (previous.isEmpty) HapticFeedback.selectionClick();
  }

  @override
  void dispose() {
    _dissolve.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final count = widget.cells.length;
    final map = AnimatedBuilder(
      animation: _dissolve,
      builder: (context, child) => widget.renderer.build(
        AtlasMapData(
          bounds: widget.bounds,
          cells: widget.cells,
          features: widget.features,
          offset: _offset,
          newCells: _newCells,
          revealOpacity: Curves.easeOut.transform(_dissolve.value),
        ),
      ),
    );
    return Stack(
      fit: StackFit.expand,
      children: [
        Semantics(
          container: true,
          label: count == 0
              ? 'Private atlas map, completely covered by fog'
              : 'Private atlas map, $count revealed ${count == 1 ? 'cell' : 'cells'}',
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onPanUpdate: (pan) => setState(() => _offset += pan.delta),
            child: map,
          ),
        ),
        Positioned(
          right: 18,
          top: 18,
          child: Column(
            children: [
              const _NorthArrow(),
              const SizedBox(height: 10),
              IconButton.filled(
                tooltip: 'Recenter map',
                style: IconButton.styleFrom(
                  backgroundColor: const Color(0xff354849),
                  foregroundColor: const Color(0xfff2eddb),
                  side: const BorderSide(color: Color(0xff596b65)),
                ),
                onPressed: () => setState(() => _offset = Offset.zero),
                icon: const Icon(Icons.my_location, size: 19),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _NorthArrow extends StatelessWidget {
  const _NorthArrow();

  @override
  Widget build(BuildContext context) => Semantics(
    label: 'North-up map',
    child: const Column(
      children: [
        Text(
          'N',
          style: TextStyle(
            color: Color(0xffe1d9bd),
            fontSize: 11,
            fontWeight: FontWeight.w700,
          ),
        ),
        Icon(Icons.navigation, size: 21, color: Color(0xffe1d9bd)),
      ],
    ),
  );
}
