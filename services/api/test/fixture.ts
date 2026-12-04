import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultFixtureDirectory } from '../src/config.js';

export interface TraceSample {
  elapsedMs: number;
  lat: number;
  lng: number;
  horizontalAccuracyM: number;
}

export type TraceName = 'walk' | 'jitter' | 'invalidAccuracy' | 'gap' | 'jump';
export interface WalkFixtures extends Record<TraceName, TraceSample[]> {
  firstRevealSeq: number;
  expectedCells: string[];
}

export const fixtureDirectory = process.env.FIXTURE_DIR ?? defaultFixtureDirectory;
export const fixtures = JSON.parse(
  await readFile(join(fixtureDirectory, 'walks.json'), 'utf8'),
) as WalkFixtures;
export const district = JSON.parse(
  await readFile(join(fixtureDirectory, 'district.json'), 'utf8'),
) as { id: string; bbox: number[]; cells: { cellId: string }[] };

export function samplesFor(
  startedAt: number, trace: TraceSample[], source: 'native' | 'fixture' = 'fixture',
) {
  return trace.map((sample, index) => ({
    ...sample, seq: index + 1, source,
    capturedAt: new Date(startedAt + sample.elapsedMs).toISOString(),
  }));
}
