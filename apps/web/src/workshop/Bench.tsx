import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, WheelEvent } from 'react';
import { MAX_POINTS_PER_OPERATION } from '../../../../packages/craft-core/index.mjs';
import type { Brush, Material, Operation, Point } from '../../../../packages/craft-core/index.mjs';
import { canvasBench, webglBench } from './bench-scene';
import type { BenchScene, View } from './bench-scene';

interface BenchProps {
  volume: Uint8Array;
  material: Material;
  brush: Brush;
  radius: number;
  mode: 'sculpt' | 'rotate';
  view: View;
  onView: (view: View) => void;
  onStroke: (stroke: Operation) => void;
  leftHanded: boolean;
  reducedMotion: boolean;
  readOnly?: boolean;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

export function Bench({ volume, material, brush, radius, mode, view, onView, onStroke, leftHanded, reducedMotion, readOnly }: BenchProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const scene = useRef<BenchScene | null>(null);
  const points = useRef<Point[]>([]);
  const contacts = useRef(new Map<number, { x: number; y: number }>());
  const track = useRef<'idle' | 'stroke' | 'orbit' | 'pinch'>('idle');
  const [degraded, setDegraded] = useState<'none' | 'canvas' | 'unavailable'>('none');
  const [fallback, setFallback] = useState(false);
  const [editing, setEditing] = useState(false);
  const currentView = useRef(view);

  useEffect(() => {
    if (!host.current) return;
    let current: BenchScene;
    try {
      current = fallback ? canvasBench(host.current) : webglBench(host.current, () => setFallback(true));
      setDegraded(fallback ? 'canvas' : 'none');
    } catch {
      if (!fallback) setFallback(true);
      else setDegraded('unavailable');
      return;
    }
    scene.current = current;
    return () => {
      current.dispose();
      scene.current = null;
    };
  }, [fallback]);

  useEffect(() => scene.current?.setPiece(volume, material), [volume, material, fallback]);
  useEffect(() => {
    currentView.current = view;
    scene.current?.setView(view);
  }, [view, fallback]);

  const changeView = (next: View) => {
    currentView.current = next;
    onView(next);
  };
  useEffect(() => scene.current?.setPreference(leftHanded, reducedMotion), [leftHanded, reducedMotion, fallback]);

  const pick = (event: PointerEvent) => {
    const rect = host.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return null;
    return scene.current?.pick((event.clientX - rect.x) / rect.width, (event.clientY - rect.y) / rect.height) ?? null;
  };

  const preview = (event: PointerEvent, record: boolean) => {
    const point = pick(event);
    scene.current?.setTarget(point, brush, radius);
    if (!point || !record || points.current.length >= MAX_POINTS_PER_OPERATION) return;
    const previous = points.current.at(-1);
    if (!previous) {
      points.current.push(point);
      return;
    }
    const spans = point.map((coordinate, axis) => coordinate - previous[axis]);
    const extent = Math.max(...spans.map(Math.abs));
    const steps = Math.ceil(extent / Math.max(1, Math.floor(radius / 2)));
    for (let step = 1; step <= steps && points.current.length < MAX_POINTS_PER_OPERATION; step++) {
      points.current.push(previous.map((coordinate, axis) => coordinate + Math.round(spans[axis] * step / steps)) as Point);
    }
  };

  const commit = () => {
    if (points.current.length) onStroke({ tool: brush, radius, points: points.current });
    points.current = [];
    setEditing(false);
  };

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button > 0 || !scene.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    contacts.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (contacts.current.size > 1) {
      // Starting a pinch completes the previous stroke exactly once.
      if (track.current === 'stroke') commit();
      track.current = 'pinch';
      scene.current.setTarget(null, brush, radius);
    } else if (mode === 'rotate' || readOnly) {
      track.current = 'orbit';
    } else {
      track.current = 'stroke';
      setEditing(true);
      preview(event, true);
    }
  };

  const move = (event: PointerEvent) => {
    const view = currentView.current;
    const old = contacts.current.get(event.pointerId);
    if (!old) {
      if (track.current === 'idle' && !readOnly && mode === 'sculpt' && event.pointerType === 'mouse') preview(event, false);
      return;
    }
    const next = { x: event.clientX, y: event.clientY };
    contacts.current.set(event.pointerId, next);
    if (track.current === 'pinch') {
      const other = [...contacts.current.entries()].find(([id]) => id !== event.pointerId)?.[1];
      if (other) {
        changeView({ ...view, zoom: clamp(view.zoom * distance(next, other) / Math.max(1, distance(old, other)), 0.6, 2.6) });
      }
    } else if (track.current === 'orbit') {
      changeView({ ...view, yaw: view.yaw - (next.x - old.x) * 0.012, pitch: clamp(view.pitch + (next.y - old.y) * 0.009, 0.13, 1.38) });
    } else if (track.current === 'stroke') {
      preview(event, true);
    }
  };

  const finish = (event: PointerEvent) => {
    if (!contacts.current.delete(event.pointerId)) return;
    if (track.current === 'stroke') commit();
    if (contacts.current.size === 0) {
      track.current = 'idle';
      scene.current?.setTarget(null, brush, radius);
    }
  };

  const cancel = () => {
    points.current = [];
    contacts.current.clear();
    track.current = 'idle';
    setEditing(false);
    scene.current?.setTarget(null, brush, radius);
  };

  const zoom = (event: WheelEvent) => {
    if (!event.ctrlKey && mode !== 'rotate' && !readOnly) return;
    const view = currentView.current;
    changeView({ ...view, zoom: clamp(view.zoom * Math.exp(-event.deltaY * 0.0025), 0.6, 2.6) });
  };

  return (
    <div className={`workshop-bench workshop-bench--${readOnly ? 'rotate' : mode}${editing ? ' is-editing' : ''}`}>
      <div
        className="workshop-bench-canvas" ref={host} aria-hidden="true"
        onPointerDown={start} onPointerMove={move} onPointerUp={finish} onLostPointerCapture={finish}
        onPointerCancel={cancel} onWheel={zoom}
        onPointerLeave={() => { if (track.current === 'idle') scene.current?.setTarget(null, brush, radius); }}
      />
      {degraded !== 'none' && <div className="workshop-bench-fallback" role="status">
        {degraded === 'canvas' ? 'Simplified preview · All brush controls available' : 'Preview unavailable · Use precise brush controls'}
      </div>}
    </div>
  );
}
