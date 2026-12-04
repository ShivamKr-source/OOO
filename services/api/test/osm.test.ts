import assert from 'node:assert/strict';
import { test } from 'node:test';
import Pbf from 'pbf';
import { coarseOsmBounds, loadOsmFeatures, parseOsmMap } from '../src/osm.js';
import { districtTiles, vectorFeatures } from '../src/osm-tiles.js';

const sourceTime = '2026-11-22T12:44:56Z';
const fetchedAt = '2026-12-02T10:30:00.000Z';
const outer = [[-122.49, 37.77], [-122.47, 37.77], [-122.47, 37.79], [-122.49, 37.79]];
const inner = [[-122.485, 37.775], [-122.48, 37.775], [-122.48, 37.785], [-122.485, 37.785]];
const separate = [[-122.465, 37.77], [-122.455, 37.77], [-122.455, 37.78], [-122.465, 37.78]];
const coordinates = (positions: number[][]) => positions.map(([lon, lat]) => ({ lon, lat }));
const ring = (positions: number[][]) => coordinates([...positions, positions[0]]);
const terrainHostname = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';

test('OpenStreetMap forests preserve disjoint outer rings and water holes', () => {
  const map = parseOsmMap({
    osm3s: { timestamp_osm_base: sourceTime },
    elements: [
      { type: 'relation', id: 2, tags: { type: 'multipolygon', natural: 'wood' }, members: [
        { type: 'way', role: 'outer', ref: 10, geometry: coordinates([outer[0], outer[1], outer[2]]) },
        { type: 'way', role: 'outer', ref: 11, geometry: coordinates([outer[0], outer[3], outer[2]]) },
        { type: 'way', role: 'inner', ref: 12, geometry: ring(inner) },
        { type: 'way', role: 'outer', ref: 13, geometry: ring(separate) },
      ] },
      { type: 'way', id: 13, tags: { landuse: 'forest' }, geometry: ring(separate) },
      { type: 'way', id: 12, tags: { natural: 'water' }, geometry: ring(inner) },
      { type: 'way', id: 14, tags: { building: 'yes', 'building:levels': '3' }, geometry: ring(inner) },
      { type: 'way', id: 15, tags: { highway: 'footway' }, geometry: coordinates([outer[1], outer[2]]) },
      { type: 'way', id: 16, tags: { natural: 'wood' }, geometry: coordinates([outer[1], outer[2]]) },
    ],
  }, fetchedAt);
  assert.equal(map.fetchedAt, fetchedAt);
  assert.equal(map.sourceTimestamp, '2026-11-22T12:44:56.000Z');
  assert.match(map.attributionUrl, /openstreetmap\.org\/copyright$/);
  assert.deepEqual(map.features.map((feature) => feature.properties.kind), ['forest', 'water', 'building', 'road']);
  const forest = map.features[0].geometry;
  assert.equal(forest.type, 'MultiPolygon');
  if (forest.type !== 'MultiPolygon') return;
  assert.equal(forest.coordinates[0].length, 2);
  assert.equal(forest.coordinates[1].length, 1);
  assert.deepEqual(forest.coordinates[0][0][0], forest.coordinates[0][0].at(-1));
  assert.equal(map.features[2].properties.height, 9);
  assert.equal(map.features[3].geometry.type, 'LineString');
  assert.equal(map.features[3].properties.width, 2);
});

test('custom Overpass receives only a quantized district and a bounded request', async () => {
  const precise = [-122.489123, 37.761234, -122.479123, 37.771234] as const;
  assert.deepEqual(coarseOsmBounds(precise), [-122.5, 37.75, -122.45, 37.8]);
  const fetcher: typeof fetch = async (input, options) => {
    if (String(input).startsWith(terrainHostname)) return new Response(null, { status: 503 });
    assert.equal(String(input), 'https://example.test/api/interpreter');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.match(new Headers(options?.headers).get('User-Agent') ?? '', /^FieldAtlas\//);
    assert.ok(options?.signal);
    const query = (options?.body as URLSearchParams).get('data') ?? '';
    assert.match(query, /37\.75,-122\.50,37\.80,-122\.45/);
    assert.match(query, /\[timeout:8\]/);
    assert.doesNotMatch(query, /489123|761234|479123|771234/);
    return Response.json({ elements: [], osm3s: { timestamp_osm_base: sourceTime } });
  };
  const map = await loadOsmFeatures(precise, { endpoint: 'https://example.test/api/interpreter', fetcher });
  assert.deepEqual(map.features, []);
  assert.equal(map.sourceTimestamp, '2026-11-22T12:44:56.000Z');
  await assert.rejects(loadOsmFeatures(precise, { endpoint: 'http://example.test', fetcher }), /HTTPS/);
  assert.throws(() => coarseOsmBounds([0, 0, 1, 1]), /single local district/);
  assert.throws(() => parseOsmMap({ elements: [], remark: 'runtime error' }), /incomplete district data/);
});

function fakeWoodTile() {
  const tile = new Pbf();
  tile.writeMessage(3, (_, layer) => {
    layer.writeStringField(1, 'landcover');
    layer.writeMessage(2, (_, feature) => {
      feature.writePackedVarint(2, [0, 0]);
      feature.writeVarintField(3, 3);
      // Move to (100,100), trace three sides, then close the ring.
      feature.writePackedVarint(4, [9, 200, 200, 26, 200, 0, 0, 200, 199, 0, 15]);
    }, null);
    layer.writeStringField(3, 'class');
    layer.writeMessage(4, (_, value) => value.writeStringField(1, 'wood'), null);
    layer.writeVarintField(5, 4096);
    layer.writeVarintField(15, 2);
  }, null);
  return tile.finish();
}

test('OpenMapTiles woodland decodes into geographic forest polygons', () => {
  const bounds = [-122.5, 37.75, -122.45, 37.8] as const;
  const tiles = districtTiles(bounds);
  assert.ok(tiles.length > 1 && tiles.length <= 20);
  const [first] = tiles;
  const [forest] = vectorFeatures(fakeWoodTile(), first);
  assert.equal(forest.properties.kind, 'forest');
  assert.equal(forest.geometry.type, 'Polygon');
  if (forest.geometry.type !== 'Polygon') return;
  const [{ 0: position }] = forest.geometry.coordinates;
  assert.ok(Math.abs(position[0] + 122.5) < .1);
  assert.ok(Math.abs(position[1] - 37.8) < .1);
});

test('OpenStreetMap and OpenMapTiles preserve surface river centerlines', () => {
  const overpass = parseOsmMap({ elements: [
    { type: 'way', id: 100, tags: { waterway: 'river' }, geometry: coordinates(outer.slice(0, 2)) },
    { type: 'way', id: 101, tags: { waterway: 'stream', tunnel: 'yes' }, geometry: coordinates(outer.slice(0, 2)) },
  ] });
  assert.equal(overpass.features.length, 1);
  assert.deepEqual(overpass.features[0].properties, { kind: 'water', width: 9 });
  assert.equal(overpass.features[0].geometry.type, 'LineString');

  const tile = new Pbf();
  tile.writeMessage(3, (_, layer) => {
    layer.writeStringField(1, 'waterway');
    for (const tags of [[0, 0], [0, 0, 1, 1]]) {
      layer.writeMessage(2, (_, feature) => {
        feature.writePackedVarint(2, tags);
        feature.writeVarintField(3, 2);
        feature.writePackedVarint(4, [9, 200, 200, 10, 200, 0]);
      }, null);
    }
    layer.writeStringField(3, 'class');
    layer.writeStringField(3, 'brunnel');
    layer.writeMessage(4, (_, value) => value.writeStringField(1, 'river'), null);
    layer.writeMessage(4, (_, value) => value.writeStringField(1, 'tunnel'), null);
    layer.writeVarintField(5, 4096);
    layer.writeVarintField(15, 2);
  }, null);
  const water = vectorFeatures(tile.finish(), districtTiles([-122.5, 37.75, -122.45, 37.8])[0]);
  assert.equal(water.length, 1);
  assert.deepEqual(water[0].properties, { kind: 'water', width: 9 });
  assert.equal(water[0].geometry.type, 'LineString');
});

test('OpenFreeMap default keeps tile downloads bounded and carries attribution', async () => {
  const template = 'https://tiles.openfreemap.org/planet/20261122_124456_pt/{z}/{x}/{y}.pbf';
  const requested = new Set<string>();
  let active = 0;
  let peak = 0;
  let terrainTried = false;
  const fetcher: typeof fetch = async (input, options) => {
    if (String(input).startsWith(terrainHostname)) {
      terrainTried = true;
      return new Response(null, { status: 503 });
    }
    if (String(input) === 'https://tiles.openfreemap.org/planet') {
      return Response.json({ tiles: [template] });
    }
    assert.match(String(input), /^https:\/\/tiles\.openfreemap\.org\/planet\/20261122_124456_pt\/\d+\/\d+\/\d+\.pbf$/);
    assert.equal(options?.redirect, 'error');
    assert.match(new Headers(options?.headers).get('User-Agent') ?? '', /^FieldAtlas\//);
    requested.add(String(input));
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    active--;
    return new Response(Uint8Array.from(fakeWoodTile()));
  };
  const { attributions, features, sourceTimestamp } = await loadOsmFeatures([-122.5, 37.75, -122.45, 37.8], { fetcher });
  assert.equal(features.length, requested.size);
  assert.ok(requested.size > 1 && requested.size <= 20);
  assert.ok(peak <= 3);
  assert.equal(terrainTried, true);
  assert.equal(sourceTimestamp, null);
  assert.deepEqual(attributions?.map(({ label }) => label), ['© OpenStreetMap contributors', '© OpenMapTiles', 'OpenFreeMap']);
});
