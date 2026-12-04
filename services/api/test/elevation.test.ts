import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { loadTerrainContours, terrainTiles, terrariumHeight } from '../src/elevation-tiles.js';

const mountains = [7.15, 46.0, 7.20, 46.05] as const;

function pngAt(heightAt: (x: number, y: number) => number) {
  const image = new PNG({ width: 256, height: 256 });
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const encoded = heightAt(x, y) + 32768;
      const offset = (y * image.width + x) * 4;
      image.data[offset] = Math.floor(encoded / 256);
      image.data[offset + 1] = Math.floor(encoded % 256);
      image.data[offset + 2] = Math.floor((encoded % 1) * 256);
      image.data[offset + 3] = 255;
    }
  }
  return Uint8Array.from(PNG.sync.write(image));
}

test('Mapzen Terrarium decodes signed and fractional elevations in meters', () => {
  assert.equal(terrariumHeight(128, 0, 0), 0);
  assert.equal(terrariumHeight(137, 219, 68), 2523.265625);
  assert.equal(terrariumHeight(127, 255, 128), -.5);
});

test('coarse terrain tiles yield deterministic elevations and local contour geometry', async () => {
  const tiles = terrainTiles(mountains);
  assert.ok(tiles.length >= 1 && tiles.length <= 6);
  const urls = new Set<string>();
  const fetcher: typeof fetch = async (input, options) => {
    const url = String(input);
    assert.match(url, /^https:\/\/s3\.amazonaws\.com\/elevation-tiles-prod\/terrarium\/\d+\/\d+\/\d+\.png$/);
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('Accept'), 'image/png');
    assert.ok(options?.signal);
    const [, x, y] = url.match(/\/(\d+)\/(\d+)\.png$/)!;
    const offsetX = (Number(x) - tiles[0].x) * 256;
    const offsetY = (Number(y) - tiles[0].y) * 256;
    urls.add(url);
    return new Response(pngAt((x, y) => 850 + (x + offsetX) * 2 + (y + offsetY) / 2), {
      headers: { 'Content-Type': 'image/png' },
    });
  };
  const contours = await loadTerrainContours(mountains, fetcher);
  assert.equal(urls.size, tiles.length);
  assert.ok(contours.length > 1 && contours.length <= 49);
  assert.deepEqual(await loadTerrainContours(mountains, fetcher), contours);
  assert.equal(new Set(contours.map(({ id }) => id)).size, contours.length);
  let segments = 0;
  for (const contour of contours) {
    assert.equal(contour.properties.kind, 'contour');
    assert.equal(contour.properties.elevation! % 20, 0);
    assert.equal(contour.geometry.type, 'MultiLineString');
    if (contour.geometry.type !== 'MultiLineString') continue;
    for (const line of contour.geometry.coordinates) {
      segments++;
      assert.equal(line.length, 2);
      assert.notDeepEqual(line[0], line[1]);
      for (const [long, lat] of line) {
        assert.ok(long >= mountains[0] - .001 && long <= mountains[2] + .001);
        assert.ok(lat >= mountains[1] - .001 && lat <= mountains[3] + .001);
      }
    }
  }
  assert.ok(segments <= 12_000);
});

test('flat, unavailable and malformed elevation tiles leave vector map loading optional', async () => {
  const flat = pngAt(() => 850.5);
  for (const fetcher of [
    async () => new Response(flat),
    async () => new Response('not a PNG'),
    async () => new Response(new Uint8Array(400_001)),
    async () => new Response(null, { status: 404 }),
    async () => { throw new TypeError('Unreachable'); },
  ]) {
    assert.deepEqual(await loadTerrainContours(mountains, fetcher), []);
  }
  const shouldNotFetch = async () => { throw new Error('Unexpected network call'); };
  assert.deepEqual(await loadTerrainContours([0, 0, 1, 1], shouldNotFetch), []);
  assert.deepEqual(await loadTerrainContours([0, 89, .05, 89.05], shouldNotFetch), []);
});
