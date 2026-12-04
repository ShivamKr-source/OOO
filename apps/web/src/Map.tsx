import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Crosshair, Footprints, Minus, Plus } from 'lucide-react';
import type { Bounds, Cell, Feature, Position } from './atlas';

type View = { x: number; y: number; zoom: number };
type Viewport = { width: number; height: number };
const home: View = { x: 0, y: 0, zoom: 1 };
type Project = (p: Position) => Position;
type DrawableFeature = {
  properties: Feature['properties'] & { elevation?: number };
  geometry: { type: string; coordinates: Position[] | Position[][] | Position[][][] };
};

function pathFor(points: Position[], project: Project) {
  const path = new Path2D();
  points.forEach((point, index) => {
    const [x, y] = project(point);
    if (index === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  });
  path.closePath();
  return path;
}

function featureShape({ geometry }: DrawableFeature, project: Project) {
  const path = new Path2D();
  const area = geometry.type === 'Polygon' || geometry.type === 'MultiPolygon';
  let parts: Position[][];
  switch (geometry.type) {
    case 'Polygon':
    case 'MultiLineString':
      parts = geometry.coordinates as Position[][];
      break;
    case 'MultiPolygon':
      parts = (geometry.coordinates as Position[][][]).flat();
      break;
    case 'LineString':
      parts = [geometry.coordinates as Position[]];
      break;
    default:
      return;
  }
  const bounds: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const part of parts) {
    part.forEach((point, index) => {
      const [x, y] = project(point);
      if (index === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
      bounds[0] = Math.min(bounds[0], x);
      bounds[1] = Math.min(bounds[1], y);
      bounds[2] = Math.max(bounds[2], x);
      bounds[3] = Math.max(bounds[3], y);
    });
    if (area && part.length) path.closePath();
  }
  return { path, bounds, area };
}

function cartography(context: CanvasRenderingContext2D, width: number, height: number, view: View, realWorld: boolean) {
  const shade = context.createRadialGradient(width * .47, height * .48, 10, width * .48, height * .5, Math.max(width, height) * .69);
  shade.addColorStop(0, '#35483e');
  shade.addColorStop(.63, '#273a33');
  shade.addColorStop(1, '#1e2e2a');
  context.fillStyle = shade;
  context.fillRect(0, 0, width, height);

  context.strokeStyle = '#d7dfbb13';
  context.lineWidth = 1;
  const spacing = 44 * view.zoom;
  const originX = ((view.x % spacing) + spacing) % spacing;
  const originY = ((view.y % spacing) + spacing) % spacing;
  context.beginPath();
  for (let x = originX; x < width; x += spacing) { context.moveTo(x, 0); context.lineTo(x, height); }
  for (let y = originY; y < height; y += spacing) { context.moveTo(0, y); context.lineTo(width, y); }
  context.stroke();

  context.strokeStyle = '#dce7b718';
  for (let index = 0; !realWorld && index < 8; index++) {
    const edge = index % 2 === 0 ? -.08 : 1.04;
    const base = (index + .6) * height / 9;
    context.beginPath();
    for (let step = 0; step <= 60; step++) {
      const progress = step / 60;
      const x = width * (edge + (edge < 0 ? 1 : -1) * (progress * .29 + Math.sin(progress * Math.PI) * .12));
      const y = base + Math.sin(progress * 3.2 + index * .46) * height * .11 + view.y * .035;
      if (step) context.lineTo(x, y);
      else context.moveTo(x, y);
    }
    context.stroke();
  }

  context.fillStyle = '#e8ecc83e';
  for (let i = 0; i < 120; i++) {
    const x = (((i * 151 + 17) % 997) / 997) * width;
    const y = (((i * 233 + 49) % 991) / 991) * height;
    context.fillRect(x, y, 1, 1);
  }
}

function textureMarks(bounds: Bounds, origin: Position, spacing: number, draw: (x: number, y: number, variation: number) => void) {
  const [left, top, right, bottom] = bounds;
  const [originX, originY] = origin;
  const fromRow = Math.floor((top - originY) / spacing);
  const toRow = Math.ceil((bottom - originY) / spacing);
  const fromColumn = Math.floor((left - originX) / spacing);
  const toColumn = Math.ceil((right - originX) / spacing);
  for (let row = fromRow; row <= toRow; row++) {
    for (let column = fromColumn; column <= toColumn; column++) {
      const noise = (Math.imul(row, 0x8da6b343) ^ Math.imul(column, 0xd8163841)) >>> 0;
      const x = originX + (column + (noise & 127) / 270) * spacing;
      const y = originY + (row + ((noise >>> 7) & 127) / 270) * spacing;
      draw(x, y, (noise >>> 14) & 255);
    }
  }
}

function drawVegetation(context: CanvasRenderingContext2D, path: Path2D, bounds: Bounds, origin: Position, scale: number, forest: boolean) {
  context.fillStyle = forest ? '#4e754e' : '#829965';
  context.fill(path, 'evenodd');
  context.save();
  context.clip(path, 'evenodd');
  const spacing = Math.max(forest ? 8 : 14, scale * (forest ? 15 : 30));
  textureMarks(bounds, origin, spacing, (x, y, variation) => {
    const radius = Math.max(1.8, Math.min(7.5, spacing * (.22 + (variation % 4) * .045)));
    context.fillStyle = forest ? '#31563e99' : '#4c714e85';
    context.beginPath();
    context.ellipse(x + radius * .15, y + radius * .32, radius, radius * .76, -.35, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = forest ? (variation % 3 ? '#71935b' : '#608655') : '#a4af76';
    context.beginPath();
    if (forest && variation % 3 === 0) {
      context.moveTo(x, y - radius * 1.21);
      context.lineTo(x + radius * .82, y + radius * .48);
      context.lineTo(x - radius * .82, y + radius * .48);
      context.closePath();
    } else {
      context.arc(x, y - radius * .16, radius * .76, 0, Math.PI * 2);
    }
    context.fill();
  });
  context.restore();
}

function drawFeatures(context: CanvasRenderingContext2D, features: DrawableFeature[], width: number, height: number, project: Project, pixelsPerMeter: number) {
  const origin = project([0, 0]);
  for (const kind of ['park', 'forest', 'contour', 'water', 'road', 'building']) {
    for (const feature of features) {
      if (feature.properties.kind !== kind) continue;
      const shape = featureShape(feature, project);
      if (!shape) continue;
      const { bounds, path, area } = shape;
      if (bounds[2] < -10 || bounds[3] < -10 || bounds[0] > width + 10 || bounds[1] > height + 10) continue;
      const visible: Bounds = [Math.max(-10, bounds[0]), Math.max(-10, bounds[1]), Math.min(width + 10, bounds[2]), Math.min(height + 10, bounds[3])];
      if ((kind === 'park' || kind === 'forest') && area) {
        drawVegetation(context, path, visible, origin, pixelsPerMeter, kind === 'forest');
      } else if (kind === 'contour') {
        const major = feature.properties.elevation !== undefined && feature.properties.elevation % 100 === 0;
        const color = major ? '#f5e0afd1' : '#e4d3a398';
        if (area) {
          context.fillStyle = color;
          context.fill(path, 'evenodd');
        } else {
          context.strokeStyle = color;
          context.lineWidth = major ? 1.2 : .7;
          context.stroke(path);
        }
      } else if (kind === 'water' && area) {
        context.fillStyle = '#527e74';
        context.fill(path, 'evenodd');
        context.strokeStyle = '#c6ca93';
        context.lineWidth = 1.35;
        context.stroke(path);
        context.save();
        context.clip(path, 'evenodd');
        context.strokeStyle = '#a2bab171';
        context.lineWidth = 1;
        textureMarks(visible, origin, Math.max(15, pixelsPerMeter * 24), (x, y, variation) => {
          context.beginPath();
          context.moveTo(x - 5, y);
          context.lineTo(x + 3 + (variation % 9), y);
          context.stroke();
        });
        context.restore();
      } else if (kind === 'water') {
        context.save();
        context.strokeStyle = '#527e74';
        context.lineCap = 'round';
        context.lineJoin = 'round';
        context.lineWidth = Math.max(1.2, Math.min(14, (feature.properties.width ?? 3) * pixelsPerMeter));
        context.stroke(path);
        context.restore();
      } else if (kind === 'road') {
        if (area) {
          context.fillStyle = '#e1c999';
          context.fill(path, 'evenodd');
        } else {
          context.save();
          context.strokeStyle = '#e1c999';
          context.lineCap = 'round';
          context.lineJoin = 'round';
          context.lineWidth = Math.max(1.2, Math.min(12, (feature.properties.width ?? 4) * pixelsPerMeter));
          context.stroke(path);
          context.restore();
        }
      } else if (kind === 'building' && area) {
        const inset = Math.min(7, (feature.properties.height ?? 8) / 2);
        context.save();
        context.translate(3, inset);
        context.fillStyle = '#3d5342';
        context.fill(path, 'evenodd');
        context.restore();
        context.fillStyle = '#ceae78';
        context.fill(path, 'evenodd');
        context.strokeStyle = '#f2dfb2';
        context.lineWidth = 1;
        context.stroke(path);
      }
    }
  }
}

function mapProjection(bounds: Bounds, { width, height }: Viewport, view: View) {
  const [west, south, east, north] = bounds;
  const xScale = Math.cos((north + south) * Math.PI / 360);
  const scale = Math.min(width / ((east - west) * xScale), height / (north - south)) * view.zoom * 1.09;
  const project: Project = ([lng, lat]) => [
    width * .5 + view.x + (lng - (west + east) * .5) * xScale * scale,
    height * .49 + view.y + ((south + north) * .5 - lat) * scale,
  ];
  return { project, pixelsPerMeter: scale / 111_320 };
}

function render(canvas: HTMLCanvasElement, bounds: Bounds, cells: Cell[], features: Feature[], view: View, viewport: Viewport, realWorld: boolean) {
  const { width, height } = viewport;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  if (width < 1 || height < 1) return;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const context = canvas.getContext('2d');
  if (!context) return;
  context.scale(ratio, ratio);
  cartography(context, width, height, view, realWorld);
  if (!cells.length) return;

  const { project, pixelsPerMeter } = mapProjection(bounds, viewport, view);
  const reveal = new Path2D();
  for (const cell of cells) reveal.addPath(pathFor(cell.boundary, project));
  context.save();
  context.fillStyle = '#849568';
  context.fill(reveal);
  context.clip(reveal);
  drawFeatures(context, features, width, height, project, pixelsPerMeter);
  context.restore();
  context.lineWidth = 1.7;
  context.strokeStyle = '#e7e1b0';
  context.stroke(reveal);
}

export function AtlasMap({ bounds, cells, features, demoPlayer, realWorld = false }: {
  bounds: Bounds; cells: Cell[]; features: Feature[]; demoPlayer?: Position; realWorld?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);
  const [view, setView] = useState(home);
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const element = canvas.current!;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setViewport((previous) => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => render(canvas.current!, bounds, cells, features, view, viewport, realWorld), [bounds, cells, features, view, viewport, realWorld]);

  const { width, height } = viewport;
  useEffect(() => {
    if (!demoPlayer || !width || !height || drag.current) return;
    const padding = Math.min(64, width * .16, height * .2);
    setView((current) => {
      const [x, y] = mapProjection(bounds, viewport, current).project(demoPlayer);
      const shiftX = Math.max(padding, Math.min(width - padding, x)) - x;
      const shiftY = Math.max(padding, Math.min(height - padding, y)) - y;
      if (!shiftX && !shiftY) return current;
      return { ...current, x: current.x + shiftX, y: current.y + shiftY };
    });
  }, [bounds, demoPlayer, height, viewport, width]);

  const marker = demoPlayer && width && height ? mapProjection(bounds, viewport, view).project(demoPlayer) : undefined;
  const recenter = () => {
    if (!demoPlayer || !width || !height) { setView(home); return; }
    setView((current) => {
      const [x, y] = mapProjection(bounds, viewport, current).project(demoPlayer);
      return { ...current, x: current.x + width * .5 - x, y: current.y + height * .49 - y };
    });
  };
  const zoom = (factor: number) => setView((current) => ({ ...current, zoom: Math.min(3, Math.max(.64, current.zoom * factor)) }));
  const keyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    const deltas: Record<string, Position> = { ArrowLeft: [28,0], ArrowRight: [-28,0], ArrowUp: [0,28], ArrowDown: [0,-28] };
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1.25); }
    else if (event.key === '-') { event.preventDefault(); zoom(.8); }
    else if (event.key === 'Home') { event.preventDefault(); recenter(); }
    else if (event.key in deltas) {
      event.preventDefault();
      const [x, y] = deltas[event.key];
      setView((value) => ({ ...value, x: value.x + x, y: value.y + y }));
    }
  };

  return <div className="atlas-map">
    <canvas ref={canvas} tabIndex={0} aria-label={cells.length ? `${cells.length} revealed ${cells.length === 1 ? 'cell' : 'cells'} on your private map` : 'Private atlas completely covered by fog'} onKeyDown={keyDown}
      className={dragging ? 'dragging' : ''}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, y: event.clientY, view };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start) setView({ ...start.view, x: start.view.x + event.clientX - start.x, y: start.view.y + event.clientY - start.y });
      }}
      onLostPointerCapture={() => { drag.current = null; setDragging(false); }}
    />
    <div className="map-compass" aria-hidden="true"><span>N</span><svg viewBox="0 0 28 28"><path d="M14 2 20 21 14 17 8 21Z" fill="currentColor"/><path d="M14 16v10" stroke="currentColor"/></svg></div>
    {!cells.length && !marker && <div className="fog-marker" aria-hidden="true"><span/><i/><span/></div>}
    {marker && <div role="img" aria-label="Demo player" style={{
      position: 'absolute', left: marker[0], top: marker[1], transform: 'translate(-50%, -50%)',
      display: 'grid', placeItems: 'center', width: 26, height: 26, pointerEvents: 'none',
      borderRadius: '50%', border: '2px solid #fff6dc', color: '#263d2e', background: '#f3ca7f',
      boxShadow: '0 0 0 4px #e8c48559, 0 3px 9px #172c2399',
    }}><Footprints size={14} strokeWidth={2.4} aria-hidden="true"/></div>}
    <div className="map-key" aria-hidden="true"><i/> Private atlas</div>
    <div className="map-controls">
      <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => zoom(1.25)}><Plus size={17}/></button>
      <button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => zoom(.8)}><Minus size={17}/></button>
      <button type="button" title="Recenter map" aria-label="Recenter map" onClick={recenter}><Crosshair size={16}/></button>
    </div>
  </div>;
}
