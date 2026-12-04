import 'dart:ui' as ui;

import 'package:field_atlas/atlas_map.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('loaded geography cannot paint through unconfirmed fog', (
    tester,
  ) async {
    final key = GlobalKey();
    final pond = {
      'geometry': {
        'type': 'Polygon',
        'coordinates': [
          [
            [.25, .25],
            [.75, .25],
            [.75, .75],
            [.25, .75],
            [.25, .25],
          ],
        ],
      },
      'properties': {'kind': 'pond'},
    };

    Future<List<int>> render(AtlasMapData data) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: RepaintBoundary(
              key: key,
              child: SizedBox(
                width: 200,
                height: 180,
                child: const FixtureRenderer().build(data),
              ),
            ),
          ),
        ),
      );
      final boundary =
          key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
      return tester
          .runAsync(() async {
            final image = await boundary.toImage();
            final bytes = await image.toByteData(
              format: ui.ImageByteFormat.rawRgba,
            );
            image.dispose();
            return bytes!.buffer.asUint8List();
          })
          .then((bytes) => bytes!);
    }

    final fog = await render(
      const AtlasMapData(
        bounds: [0, 0, 1, 1],
        cells: [],
        features: [],
        offset: Offset.zero,
      ),
    );
    final fogWithPond = await render(
      AtlasMapData(
        bounds: const [0, 0, 1, 1],
        cells: const [],
        features: [pond],
        offset: Offset.zero,
      ),
    );
    final reveal = await render(
      AtlasMapData(
        bounds: const [0, 0, 1, 1],
        cells: const [
          {
            'cellId': 'test',
            'boundary': [
              [.25, .25],
              [.75, .25],
              [.75, .75],
              [.25, .75],
              [.25, .25],
            ],
          },
        ],
        features: [pond],
        offset: Offset.zero,
      ),
    );
    expect(fogWithPond, fog);
    expect(reveal, isNot(fog));
  });
}
