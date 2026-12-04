import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { evaluateSample } from '../src/evaluator.js';
import type { Checkpoint } from '../src/evaluator.js';
import { openCheckpoint, readCursor, sealCheckpoint, signCursor } from '../src/privacy.js';
import { district, fixtures, samplesFor } from './fixture.js';
import type { TraceName } from './fixture.js';

const startMs = Date.UTC(2026, 0, 15);
const clock = {
  startMs, captureUntilMs: startMs + 7_200_000, receivedMs: startMs,
  source: 'fixture' as const, resolution: 10,
};
const cells = new Set(district.cells.map(({ cellId }) => cellId));
const eligible = (cell: string) => cells.has(cell);

function evaluate(trace: TraceName) {
  let checkpoint: Checkpoint = {};
  return samplesFor(startMs, fixtures[trace]).map((sample) => {
    const result = evaluateSample(checkpoint, sample, clock, eligible);
    checkpoint = result.next;
    return result;
  });
}

test('fixture reveals successive H3 cells using stable observed sample pairs', () => {
  const results = evaluate('walk');
  assert.deepEqual(results.flatMap((item) => item.cellId ?? []), fixtures.expectedCells);
  assert.equal(results.findIndex((item) => item.cellId) + 1, fixtures.firstRevealSeq);
  assert.equal(results.some((item) => item.reason), false);
});

test('stationary jitter, invalid accuracy, time gaps and jumps leave fog covered', () => {
  for (const trace of ['jitter', 'invalidAccuracy', 'gap', 'jump'] as const) {
    assert.equal(evaluate(trace).some((item) => item.cellId), false, trace);
  }
  assert.ok(evaluate('invalidAccuracy').every((item) => item.reason === 'invalid_accuracy'));
  assert.ok(evaluate('jump').some((item) => item.reason === 'implausible_jump'));
});

test('moving evidence cannot bridge a pause boundary', () => {
  const samples = samplesFor(startMs, fixtures.walk);
  let checkpoint: Checkpoint = {};
  for (const sample of samples.slice(0, fixtures.firstRevealSeq - 1)) {
    checkpoint = evaluateSample(checkpoint, sample, clock, eligible).next;
  }
  assert.ok(checkpoint.candidate);
  const afterPause = { ...samples[fixtures.firstRevealSeq - 1], segment: 1 };
  const result = evaluateSample(checkpoint, afterPause, clock, eligible);
  assert.equal(result.cellId, undefined);
  assert.equal(result.next.anchor, undefined);
});

test('native samples reject mock locations, future captures and stale buffered samples', () => {
  const native = { ...clock, source: 'native' as const };
  const samples = samplesFor(startMs, fixtures.walk, 'native');
  assert.equal(evaluateSample({}, { ...samples[0], mocked: true }, native, eligible).reason, 'unsupported_source');
  assert.equal(evaluateSample({}, samples[1], native, eligible).reason, 'clock_drift');
  assert.equal(evaluateSample({}, samples[0], { ...native, receivedMs: startMs + 86_400_001 }, eligible).reason,
    'sample_expired');
  assert.equal(evaluateSample({}, samples[0], native, eligible).reason, undefined);
});

test('encrypted checkpoint binds to the walk and map cursor binds to the account', () => {
  const key = Buffer.alloc(32, 71);
  const checkpoint = evaluate('walk')[3].next;
  const sealed = sealCheckpoint(key, 'walk-a', checkpoint);
  assert.deepEqual(openCheckpoint(key, 'walk-a', sealed), JSON.parse(JSON.stringify(checkpoint)));
  assert.throws(() => openCheckpoint(key, 'walk-b', sealed));
  const cursor = signCursor('secret-for-unit-test', { kind: 'delta', player: 'alpha', revision: 4 });
  assert.equal(readCursor('secret-for-unit-test', cursor, 'delta', 'alpha')?.revision, 4);
  assert.equal(readCursor('secret-for-unit-test', cursor, 'delta', 'beta'), undefined);
});

test('production configuration rejects fixture mode and its local issuer', () => {
  assert.throws(() => readConfig({ NODE_ENV: 'production', ENABLE_FIXTURES: 'true' }), /Fixture mode/);
  assert.throws(() => readConfig({
    NODE_ENV: 'production', OIDC_ISSUER: 'http://localhost:8081',
    OIDC_AUDIENCE: 'test', DATABASE_URL: 'postgres://db/test',
  }), /non-fixture HTTPS OIDC issuer/);
});
