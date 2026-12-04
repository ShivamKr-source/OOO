import { latLngToCell } from 'h3-js';
import type { TerrainVisit } from './economy-terrain.js';

const MAX_GAP_MS = 45_000;
const MIN_CONFIRM_MS = 5_000;
const MAX_ACCURACY_M = 25;
const ANCHOR_RADIUS_M = 30;
const MAX_SPEED_M_PER_SECOND = 4;
const MAX_UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5_000;

export interface WalkClock {
  startMs: number;
  captureUntilMs: number;
  receivedMs: number;
  source: 'native' | 'fixture';
  resolution: number;
}

export interface Fix {
  lat: number;
  lng: number;
  accuracy: number;
  elapsedMs: number;
}

export interface Checkpoint {
  clock?: { segment: number; elapsedMs: number; capturedMs: number };
  previous?: Fix;
  anchorFirst?: Fix;
  anchor?: Fix;
  movementEstablished?: true;
  terrainVisit?: TerrainVisit;
  candidate?: { cellId: string; elapsedMs: number };
}

interface Evaluation {
  next: Checkpoint;
  cellId?: string;
  reason?: string;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function distanceM(a: Fix, b: Fix) {
  const toRad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * toRad / 2) ** 2 +
    Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) *
    Math.sin((b.lng - a.lng) * toRad / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function evaluateSample(
  previous: Checkpoint,
  sample: Record<string, unknown>,
  lease: WalkClock,
  eligible: (cellId: string, lat: number, lng: number) => boolean,
): Evaluation {
  const { capturedAt, elapsedMs, lat, lng, horizontalAccuracyM, source, mocked } = sample;
  const segment = sample.segment ?? 0;
  const reset = (reason: string, clock = previous.clock) => ({ reason, next: { clock } });

  if (source !== lease.source || mocked === true || (mocked != null && mocked !== false)) {
    return reset('unsupported_source');
  }
  const capturedMs = typeof capturedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(capturedAt)
    ? Date.parse(capturedAt)
    : NaN;
  if (!Number.isSafeInteger(segment) || typeof segment !== 'number' || segment < 0 ||
      !Number.isSafeInteger(elapsedMs) || typeof elapsedMs !== 'number' || elapsedMs < 0 ||
      !Number.isFinite(capturedMs)) {
    return reset('invalid_clock');
  }
  if (capturedMs < lease.startMs || capturedMs > lease.captureUntilMs ||
      elapsedMs > lease.captureUntilMs - lease.startMs + MAX_CLOCK_SKEW_MS) {
    return reset('outside_capture_lease');
  }
  if (lease.receivedMs - capturedMs > MAX_UPLOAD_AGE_MS) return reset('sample_expired');

  // Development fixture replay advances its capture clock while retaining the native validators.
  const captureOffset = capturedMs - (lease.startMs + elapsedMs);
  if (lease.source === 'fixture') {
    if (captureOffset !== 0) return reset('clock_drift');
  } else if (capturedMs > lease.receivedMs + MAX_CLOCK_SKEW_MS ||
      Math.abs(captureOffset) > MAX_CLOCK_SKEW_MS) {
    return reset('clock_drift');
  }

  const clock = { segment, elapsedMs, capturedMs };
  const last = previous.clock;
  if (last && (segment < last.segment || elapsedMs <= last.elapsedMs || capturedMs <= last.capturedMs)) {
    return reset('clock_regression');
  }
  const gap = last && (segment !== last.segment || elapsedMs - last.elapsedMs > MAX_GAP_MS);
  if (last && Math.abs((capturedMs - last.capturedMs) - (elapsedMs - last.elapsedMs)) > MAX_CLOCK_SKEW_MS) {
    return reset('clock_drift', clock);
  }
  if (!finite(lat) || !finite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return reset('invalid_coordinates', clock);
  }
  if (!finite(horizontalAccuracyM) || horizontalAccuracyM <= 0 || horizontalAccuracyM > MAX_ACCURACY_M) {
    // A weak fix clears candidate evidence while leaving the last known movement baseline intact.
    return {
      reason: 'invalid_accuracy',
      next: gap ? { clock } : { ...previous, clock, candidate: undefined },
    };
  }

  const cellId = latLngToCell(lat, lng, lease.resolution);
  if (!eligible(cellId, lat, lng)) return reset('outside_pilot', clock);
  const fix = { lat, lng, accuracy: horizontalAccuracyM, elapsedMs };
  const next = gap ? { clock } : { ...previous, clock };
  if (next.previous) {
    const seconds = (elapsedMs - next.previous.elapsedMs) / 1000;
    if (seconds > MAX_GAP_MS / 1000) {
      return { next: { clock, previous: fix, anchorFirst: fix } };
    }
    const reachable = Math.max(ANCHOR_RADIUS_M, MAX_SPEED_M_PER_SECOND * seconds +
      next.previous.accuracy + fix.accuracy);
    if (distanceM(next.previous, fix) > reachable) return reset('implausible_jump', clock);
  }
  next.previous = fix;
  if (!next.anchor) {
    if (next.anchorFirst && distanceM(next.anchorFirst, fix) <= ANCHOR_RADIUS_M) {
      next.anchor = { ...next.anchorFirst, accuracy: Math.max(fix.accuracy, next.anchorFirst.accuracy) };
      next.anchorFirst = undefined;
    } else {
      next.anchorFirst = fix;
    }
    return { next };
  }

  if (distanceM(next.anchor, fix) < Math.max(ANCHOR_RADIUS_M, next.anchor.accuracy + fix.accuracy)) {
    next.candidate = undefined;
    return { next };
  }

  next.movementEstablished = true;
  if (next.candidate?.cellId === cellId) {
    const separation = elapsedMs - next.candidate.elapsedMs;
    if (separation >= MIN_CONFIRM_MS && separation <= MAX_GAP_MS) {
      next.candidate = undefined;
      return { next, cellId };
    }
    if (separation < MIN_CONFIRM_MS) return { next };
  }
  next.candidate = { cellId, elapsedMs };
  return { next };
}
