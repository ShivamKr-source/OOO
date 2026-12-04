import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { distanceM, evaluateSample } from '../../../services/api/src/evaluator.ts';
import { advanceDemoWalk, createDemoWalk } from '../src/demo-walk.ts';

const district = JSON.parse(await readFile(new URL('../../../fixtures/district.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(await readFile(new URL('../../../fixtures/walks.json', import.meta.url), 'utf8'));
const origin = fixture.walk[0];
const startedAt = '2026-01-15T00:00:00.000Z';
const startMs = Date.parse(startedAt);
const walk = () => createDemoWalk(origin, startedAt, district.bbox);

const idle = new Set();
const east = new Set(['d']);

function confirmedCells(samples) {
  const clock = {
    startMs, captureUntilMs: startMs + 7_200_000, receivedMs: startMs,
    source: 'fixture', resolution: district.resolution,
  };
  const eligible = new Set(district.cells.map(({ cellId }) => cellId));
  const cells = new Set();
  let checkpoint = {};
  for (const sample of samples) {
    const evaluated = evaluateSample(checkpoint, sample, clock, (cellId) => eligible.has(cellId));
    assert.equal(evaluated.reason, undefined);
    checkpoint = evaluated.next;
    if (evaluated.cellId) cells.add(evaluated.cellId);
  }
  return [...cells];
}

test('stationary simulation queues evenly timed fixes without revealing a cell', () => {
  const first = advanceDemoWalk(walk(), 0, idle);
  const second = advanceDemoWalk(first.walk, 12_500, idle);
  const third = advanceDemoWalk(second.walk, 44_999, idle);
  const samples = [...first.samples, ...second.samples, ...third.samples];
  assert.deepEqual(samples.map(({ seq }) => seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(samples.map(({ elapsedMs }) => elapsedMs), [0, 5000, 10000, 15000, 20000, 25000, 30000, 35000, 40000]);
  assert.ok(samples.every((sample) => sample.lat === origin.lat && sample.lng === origin.lng &&
    Date.parse(sample.capturedAt) === startMs + sample.elapsedMs));
  assert.deepEqual(confirmedCells(samples), []);
  assert.deepEqual(advanceDemoWalk(third.walk, 12_000, idle), { walk: third.walk, samples: [] });
});

test('holding D produces two Willowmere discoveries through the server evaluator', () => {
  const result = advanceDemoWalk(walk(), 50_000, east);
  assert.ok(result.walk.position.lng > origin.lng);
  assert.equal(result.walk.position.lat, origin.lat);
  assert.deepEqual(confirmedCells(result.samples), fixture.expectedCells.slice(0, 2));
});

test('WASD cancels opposing keys and normalizes diagonal distance', () => {
  const north = advanceDemoWalk(walk(), 5_000, new Set(['w'])).walk.position;
  const northeast = advanceDemoWalk(walk(), 5_000, new Set(['w', 'd'])).walk.position;
  const stationary = advanceDemoWalk(walk(), 5_000, new Set(['w', 's', 'a', 'd'])).walk.position;
  const toFix = (position) => ({ ...position, accuracy: 6, elapsedMs: 0 });
  assert.ok(north.lat > origin.lat && northeast.lat > origin.lat && northeast.lng > origin.lng);
  assert.ok(Math.abs(distanceM(toFix(origin), toFix(north)) - 15) < .01);
  assert.ok(Math.abs(distanceM(toFix(origin), toFix(northeast)) - 15) < .01);
  assert.deepEqual(stationary, { lng: origin.lng, lat: origin.lat });
});

test('district and lease limits bound movement and emitted drafts', () => {
  const initial = createDemoWalk(origin, startedAt, [
    origin.lng - .00005, origin.lat - .00005, origin.lng + .00005, origin.lat + .00005,
  ], new Date(startMs + 11_500).toISOString());
  const result = advanceDemoWalk(initial, 100_000, new Set(['w', 'd']));
  assert.deepEqual(result.walk.position, { lng: initial.bounds[2], lat: initial.bounds[3] });
  assert.equal(result.walk.elapsedMs, 11_500);
  assert.deepEqual(result.samples.map((sample) => sample.elapsedMs), [0, 5000, 10000]);
  assert.deepEqual(advanceDemoWalk(result.walk, 200_000, east).samples, []);
});
