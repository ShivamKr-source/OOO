import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Axis3D, Box, Circle, Cylinder, Hand, Lock, Maximize, Minus, Plus,
  Redo2, RotateCcw, RotateCw, Save, Scissors, Sparkles, Undo2,
} from 'lucide-react';
import {
  decodeDraft, GRID, MAX_OPERATIONS, MAX_POINTS_PER_OPERATION, MAX_TOTAL_POINTS,
  replay, shapeStats, volumeIndex,
} from '../../../../packages/craft-core/index.mjs';
import type { Brush, Draft, Material, Operation, Point, Primitive } from '../../../../packages/craft-core/index.mjs';
import { Bench } from './Bench';
import { INITIAL_VIEW } from './bench-scene';
import type { View } from './bench-scene';
import './workshop.css';

export type WorkshopRequest = <T>(path: string, options?: RequestInit) => Promise<T>;

interface WorkshopProps {
  playerId: string;
  request: WorkshopRequest;
  onInventoryChanged?: () => void;
  section?: 'bench' | 'gallery';
  showHeading?: boolean;
  reducedMotion?: boolean;
}

interface InventoryResource {
  id: Material;
  quantity: number;
  carryMs: number;
  creditedMs: number;
}

interface Recipe {
  id: string;
  name: string;
  material: Material;
  cost: Partial<Record<Material, number>>;
}

export interface GalleryCraft {
  id: string;
  title: string;
  material: Material;
  visibility: 'private' | 'shared';
  createdAt: string;
  ownerName?: string;
  version: { id: string; revision?: number; shapeHash: string; draft: Draft; stats: ReturnType<typeof shapeStats> };
}

interface SavedDraft {
  draft: Draft;
  title: string;
  savedAt: string;
  leftHanded: boolean;
  still: boolean;
  target?: { craftId: string; baseVersionId: string };
  finalizedSignature?: string;
}

type PendingSave = { body: string; key: string };
type CraftJob = {
  id: string;
  status: 'queued' | 'complete' | 'failed';
  craftId?: string | null;
  versionId?: string | null;
  error?: { code: string; message: string | null };
};

const TITLE_LIMIT = 60;
const trimToTitleLimit = (title: string) => [...title].slice(0, TITLE_LIMIT).join('');

const MATERIALS: Material[] = ['wood', 'rock', 'water'];
const materialNames: Record<Material, string> = { wood: 'Wood', rock: 'Stone', water: 'Water' };
const materialSwatch: Record<Material, string> = { wood: '#aa7044', rock: '#839085', water: '#639080' };
const brushes = [
  { id: 'add', name: 'Add', icon: Plus, description: 'Build up the surface.' },
  { id: 'carve', name: 'Carve', icon: Scissors, description: 'Remove material.' },
  { id: 'smooth', name: 'Smooth', icon: Sparkles, description: 'Even out the edges.' },
] as const;
const blanks = [
  { id: 'block', icon: Box, name: 'Block' },
  { id: 'sphere', icon: Circle, name: 'Sphere' },
  { id: 'cylinder', icon: Cylinder, name: 'Cylinder' },
] as const;

function blank(material: Material = 'wood', primitive: Primitive = 'block'): Draft {
  return { formatVersion: 1, material, primitive, operations: [] };
}

function readDraft(key: string): SavedDraft {
  const initial = { draft: blank(), title: '', savedAt: '', leftHanded: false, still: false };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return initial;
    const state = JSON.parse(raw);
    return {
      draft: decodeDraft(state.draft),
      title: typeof state.title === 'string' ? trimToTitleLimit(state.title) : '',
      savedAt: typeof state.savedAt === 'string' ? state.savedAt : '',
      leftHanded: state.leftHanded === true,
      still: state.still === true,
      target: typeof state.target?.craftId === 'string' && typeof state.target?.baseVersionId === 'string' ? state.target : undefined,
      finalizedSignature: typeof state.finalizedSignature === 'string' ? state.finalizedSignature : undefined,
    };
  } catch {
    return initial;
  }
}

function saveAttempt(key: string, body: string, memory: PendingSave | null): PendingSave {
  if (memory?.body === body) return memory;
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (stored?.body === body && typeof stored.key === 'string') return stored;
  } catch {
    // A new attempt can still be made if local storage is unavailable.
  }
  const attempt = { body, key: crypto.randomUUID() };
  try { localStorage.setItem(key, JSON.stringify(attempt)); } catch { /* Keep the live idempotency key. */ }
  return attempt;
}

function CraftThumbnail({ craft }: { craft: GalleryCraft }) {
  const host = useRef<HTMLCanvasElement | null>(null);
  const ink = materialSwatch[craft.material];
  const projection = useMemo(() => {
    const saved = craft.version.stats.silhouette;
    return typeof saved === 'string' && saved.length === GRID * GRID && /^[01]+$/.test(saved)
      ? saved
      : shapeStats(replay(craft.version.draft)).silhouette;
  }, [craft]);
  useEffect(() => {
    const ctx = host.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, GRID, GRID);
    ctx.fillStyle = ink;
    for (let i = 0; i < projection.length; i++) {
      if (projection[i] === '1') ctx.fillRect(i % GRID, GRID - 1 - Math.floor(i / GRID), 1, 1);
    }
  }, [ink, projection]);
  return <canvas className="workshop-craft-thumb" ref={host} width={GRID} height={GRID} aria-hidden="true" />;
}

const axisNames = ['X', 'Y', 'Z'];
const center: Point = [24, 17, 24];
const bounded = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function CameraTools({ view, onView, readOnly }: { view: View; onView: (view: View) => void; readOnly?: boolean }) {
  return <div className="workshop-camera" aria-label={readOnly ? 'Saved piece camera' : 'Worktable camera'}>
    <button type="button" title="Rotate left" aria-label="Rotate left" onClick={() => onView({ ...view, yaw: view.yaw + Math.PI / 6 })}><RotateCcw size={16} /></button>
    <button type="button" title="Rotate right" aria-label="Rotate right" onClick={() => onView({ ...view, yaw: view.yaw - Math.PI / 6 })}><RotateCw size={16} /></button>
    <button type="button" title="Zoom out" aria-label="Zoom out" disabled={view.zoom <= 0.6} onClick={() => onView({ ...view, zoom: bounded(view.zoom / 1.25, 0.6, 2.6) })}><Minus size={16} /></button>
    <button type="button" title="Zoom in" aria-label="Zoom in" disabled={view.zoom >= 2.6} onClick={() => onView({ ...view, zoom: bounded(view.zoom * 1.25, 0.6, 2.6) })}><Plus size={16} /></button>
    <button type="button" title="Reset view" aria-label="Reset view" onClick={() => onView(INITIAL_VIEW)}><Maximize size={15} /></button>
  </div>;
}

function PieceViewer({ craft, request, close, changed, announce, publicView, onEdit }: {
  craft: GalleryCraft; request: WorkshopRequest; close: () => void;
  changed: (craft: GalleryCraft) => void; announce: (notice: string) => void;
  publicView: boolean; onEdit: () => void;
}) {
  const [view, onView] = useState<View>(INITIAL_VIEW);
  const [sharing, setSharing] = useState(false);
  const [confirmEdit, setConfirmEdit] = useState(false);
  const volume = useMemo(() => replay(craft.version.draft), [craft.version.draft]);
  const toggleSharing = async () => {
    setSharing(true);
    const visibility = craft.visibility === 'private' ? 'shared' : 'private';
    try {
      await request(`/crafts/${encodeURIComponent(craft.id)}/sharing`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility }),
      });
      changed({ ...craft, visibility });
      announce(visibility === 'shared' ? 'This piece can now appear in the shared gallery.' : 'This piece is private again.');
    } catch (error) {
      announce(error instanceof Error ? error.message : 'Sharing could not be updated.');
    } finally {
      setSharing(false);
    }
  };
  return <section className="workshop-viewer" aria-label="Saved piece">
    <div className="workshop-stage">
      <div className="workshop-stage-head">
        <div><p>Saved piece</p><h3>{craft.title}</h3></div>
        <button className="workshop-dark-button" type="button" onClick={close}>Back to gallery</button>
      </div>
      <Bench volume={volume} material={craft.material} brush="add" radius={1} mode="rotate"
        view={view} onView={onView} onStroke={() => {}} leftHanded={false} reducedMotion readOnly />
      <div className="workshop-stage-foot"><span>Drag to turn this piece</span><CameraTools view={view} onView={onView} readOnly /></div>
    </div>
    <aside className="workshop-panel">
      <h3>{craft.title}</h3>
      <p className="workshop-kind"><span className="workshop-swatch" style={{ background: materialSwatch[craft.material] }} /> {materialNames[craft.material]}</p>
      <p className="workshop-caption">{publicView ? (craft.ownerName ?? 'Explorer') :
        <><Lock size={14} /> {craft.visibility === 'private' ? 'Only you can see this piece.' : 'This piece is shared with other players.'}</>}</p>
      {craft.version.revision !== undefined && <p className="workshop-caption">Version {craft.version.revision}</p>}
      {!publicView && <div className="workshop-viewer-actions">
        <button type="button" className="workshop-secondary" disabled={sharing} onClick={() => void toggleSharing()}>
          {sharing ? 'Updating…' : craft.visibility === 'private' ? 'Share piece' : 'Make private'}
        </button>
        <button type="button" className="workshop-secondary" onClick={() => setConfirmEdit(true)}>Edit a new version</button>
      </div>}
      {confirmEdit && <div className="workshop-confirm">
        <p>Replace the current worktable draft and edit this piece?</p>
        <div><button className="workshop-primary" type="button" onClick={onEdit}>Open as draft</button>
          <button className="workshop-secondary" type="button" onClick={() => setConfirmEdit(false)}>Cancel</button></div>
      </div>}
    </aside>
  </section>;
}

function WorkshopSession({ playerId, request, onInventoryChanged, section = 'bench', showHeading = true, reducedMotion = false }: WorkshopProps) {
  const key = `field-atlas:workshop:v1:${playerId}`;
  const [saved, setSaved] = useState(() => readDraft(key));
  const [storedAt, setStoredAt] = useState(saved.savedAt);
  const [redo, setRedo] = useState<Operation[]>([]);
  const [tab, setTab] = useState(section);
  const [brush, setBrush] = useState<Brush>('add');
  const [mode, setMode] = useState<'sculpt' | 'rotate'>('sculpt');
  const [radius, setRadius] = useState(3);
  const [view, onView] = useState<View>(INITIAL_VIEW);
  const [point, setPoint] = useState<Point>(center);
  const [inventory, setInventory] = useState<InventoryResource[] | null>(null);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [crafts, setCrafts] = useState<GalleryCraft[]>([]);
  const [sharedCrafts, setSharedCrafts] = useState<GalleryCraft[]>([]);
  const [galleryScope, setGalleryScope] = useState<'private' | 'shared'>('private');
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmBlank, setConfirmBlank] = useState<Primitive | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [mediaStill, setMediaStill] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const attempt = useRef<PendingSave | null>(null);
  const openAttempt = useRef(0);
  const { draft } = saved;
  const motionLocked = reducedMotion || mediaStill;
  const volume = useMemo(() => replay(draft), [draft]);
  const count = draft.operations.reduce((total, stroke) => total + stroke.points.length, 0);
  const recipe = recipes.find((item) => item.material === draft.material);
  const cost = recipe ? Object.entries(recipe.cost) as [Material, number][] : [];
  const canAfford = Boolean(recipe) && cost.every(([id, required]) => (inventory?.find((item) => item.id === id)?.quantity ?? 0) >= required);
  const visibleCrafts = galleryScope === 'shared' ? sharedCrafts : crafts;
  const selectedCraft = visibleCrafts.find((item) => item.id === selected);
  const draftSignature = JSON.stringify({ draft, title: saved.title.trim() });
  const alreadySaved = Boolean(saved.target && saved.finalizedSignature === draftSignature);
  const limitReached = draft.operations.length >= MAX_OPERATIONS || count >= MAX_TOTAL_POINTS;
  const tool = brushes.find((item) => item.id === brush)!;

  useEffect(() => {
    setTab(section);
    setSelected(null);
  }, [section]);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setMediaStill(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (!saved.savedAt) return;
    try {
      localStorage.setItem(key, JSON.stringify(saved));
      setStoredAt(saved.savedAt);
    } catch {
      setStoredAt('');
    }
  }, [saved, key]);

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      request<{ resources: InventoryResource[] }>('/inventory'),
      request<{ recipes: Recipe[] }>('/craft-recipes'),
      request<{ crafts: GalleryCraft[] }>('/crafts'),
    ]).then(([stock, costs, gallery]) => {
      if (!active) return;
      if (stock.status === 'fulfilled') setInventory(stock.value.resources);
      if (costs.status === 'fulfilled') setRecipes(costs.value.recipes);
      if (gallery.status === 'fulfilled') setCrafts(gallery.value.crafts);
      if ([stock, costs, gallery].some((result) => result.status === 'rejected')) {
        setNotice('The worktable is available offline. Reconnect to update materials and saved pieces.');
      }
    });
    return () => { active = false; };
  }, [request]);

  const edit = (next: Partial<SavedDraft>) => setSaved((previous) => ({ ...previous, ...next, savedAt: new Date().toISOString() }));

  const onStroke = (operation: Operation) => {
    if (saving || limitReached) return;
    const points = operation.points.slice(0, Math.min(MAX_POINTS_PER_OPERATION, MAX_TOTAL_POINTS - count));
    if (!points.length) return;
    edit({ draft: { ...draft, operations: [...draft.operations, { ...operation, points }] } });
    setRedo([]);
    setNotice('');
  };

  const undo = () => {
    const last = draft.operations.at(-1);
    if (!last) return;
    setRedo([last, ...redo]);
    edit({ draft: { ...draft, operations: draft.operations.slice(0, -1) } });
  };

  const redoStroke = () => {
    if (!redo.length) return;
    edit({ draft: { ...draft, operations: [...draft.operations, redo[0]] } });
    setRedo(redo.slice(1));
  };

  const chooseBlank = (primitive: Primitive) => {
    if (draft.operations.length) {
      setConfirmBlank(primitive);
      return;
    }
    placeBlank(primitive);
  };

  const placeBlank = (primitive: Primitive) => {
    const next = blank(draft.material, primitive);
    const initial = replay(next);
    let y = GRID - 1;
    while (y > 0 && !initial[volumeIndex(24, y, 24)]) y--;
    edit({ draft: next });
    setPoint([24, y, 24]);
    setRedo([]);
    setConfirmBlank(null);
    setNotice('A fresh blank is on the worktable.');
  };

  const refresh = async (scope = galleryScope) => {
    setRestoring(true);
    const [stock, costs, gallery] = await Promise.allSettled([
      request<{ resources: InventoryResource[] }>('/inventory'),
      request<{ recipes: Recipe[] }>('/craft-recipes'),
      request<{ crafts: GalleryCraft[] }>(scope === 'shared' ? '/crafts/shared' : '/crafts'),
    ]);
    if (stock.status === 'fulfilled') setInventory(stock.value.resources);
    if (costs.status === 'fulfilled') setRecipes(costs.value.recipes);
    if (gallery.status === 'fulfilled') {
      const store = scope === 'shared' ? setSharedCrafts : setCrafts;
      store(gallery.value.crafts);
    }
    setRestoring(false);
    return stock.status === 'fulfilled' && costs.status === 'fulfilled' && gallery.status === 'fulfilled';
  };

  const finalize = async () => {
    if (!recipe || !canAfford || saving || alreadySaved) return;
    const title = saved.title.trim();
    if (!title) {
      setNotice('Give the piece a name before saving.');
      return;
    }
    setSaving(true);
    setNotice('');
    const body = JSON.stringify({ recipeId: recipe.id, draft, title, ...saved.target });
    attempt.current = saveAttempt(`${key}:finalize`, body, attempt.current);
    try {
      let result = await request<CraftJob>('/crafts:finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.current.key },
        body,
      });
      for (let poll = 0; result.status === 'queued' && poll < 6; poll++) {
        await new Promise((resolve) => window.setTimeout(resolve, 500 * (poll + 1)));
        result = await request<CraftJob>(`/craft-jobs/${encodeURIComponent(result.id)}`);
      }
      if (result.status === 'failed') throw new Error(result.error?.message ?? 'This piece could not be saved. Your draft is still here.');
      if (result.status === 'queued') {
        setNotice('Your piece is still processing. Return to save again or refresh your gallery.');
        return;
      }
      if (!result.craftId || !result.versionId) throw new Error('The saved piece has no gallery entry yet.');
      edit({
        target: { craftId: result.craftId, baseVersionId: result.versionId },
        finalizedSignature: draftSignature,
      });
      const fresh = await refresh('private');
      onInventoryChanged?.();
      if (fresh) {
        setGalleryScope('private');
        setSelected(result.craftId);
        setTab('gallery');
      }
      setNotice(fresh ? 'Your piece is saved to the private gallery.' : 'Your piece was saved. Reconnect to open the gallery.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'This piece could not be saved. Your draft is still here.');
    } finally {
      setSaving(false);
    }
  };

  const openCraft = async (craft: GalleryCraft) => {
    if (galleryScope === 'private') {
      setSelected(craft.id);
      return;
    }
    const interaction = ++openAttempt.current;
    try {
      const { craft: current } = await request<{ craft: GalleryCraft }>(`/crafts/${encodeURIComponent(craft.id)}`);
      if (interaction !== openAttempt.current) return;
      setSharedCrafts((items) => items.map((item) => item.id === current.id ? current : item));
      setSelected(current.id);
    } catch {
      if (interaction !== openAttempt.current) return;
      setSharedCrafts((items) => items.filter((item) => item.id !== craft.id));
      setNotice('This shared piece is no longer available.');
    }
  };

  const selectScope = (scope: 'private' | 'shared') => {
    openAttempt.current++;
    setGalleryScope(scope);
    setSelected(null);
    setNotice('');
    void refresh(scope).then((ok) => {
      if (!ok) setNotice('The gallery could not be refreshed.');
    });
  };

  const editVersion = (craft: GalleryCraft) => {
    const draft = decodeDraft(craft.version.draft);
    edit({
      draft, title: craft.title, target: { craftId: craft.id, baseVersionId: craft.version.id },
      finalizedSignature: JSON.stringify({ draft, title: craft.title }),
    });
    setRedo([]);
    setNotice('Changes will be saved as a new private version.');
    setTab('bench');
    setSelected(null);
  };

  const changeTab = (next: 'bench' | 'gallery') => {
    openAttempt.current++;
    setTab(next);
    setSelected(null);
    setNotice('');
  };

  return <article className="workshop">
    <header className={`workshop-header${showHeading ? '' : ' workshop-header--toolbar'}`}>
      {showHeading && <div><h1>Workshop</h1><p>Shape materials gathered on your walks.</p></div>}
      <div className="workshop-tabs" aria-label="Workshop view">
        <button type="button" aria-pressed={tab === 'bench'} onClick={() => changeTab('bench')}>Worktable</button>
        <button type="button" aria-pressed={tab === 'gallery'} onClick={() => changeTab('gallery')}>Gallery</button>
      </div>
    </header>
    {notice && <div className="workshop-notice" role="status">{notice}</div>}
    {tab === 'gallery' ? selectedCraft ? (
      <PieceViewer key={selectedCraft.id} craft={selectedCraft} request={request} close={() => setSelected(null)}
        changed={(next) => setCrafts((items) => items.map((item) => item.id === next.id ? next : item))} announce={setNotice}
        publicView={galleryScope === 'shared'} onEdit={() => editVersion(selectedCraft)} />
    ) : (
      <section className="workshop-gallery" aria-label="Craft gallery">
        <div className="workshop-gallery-head">
          <div className="workshop-tabs" aria-label="Gallery collection">
            <button type="button" aria-pressed={galleryScope === 'private'} onClick={() => selectScope('private')}>My pieces</button>
            <button type="button" aria-pressed={galleryScope === 'shared'} onClick={() => selectScope('shared')}>Shared</button>
          </div>
          <button type="button" className="workshop-secondary" onClick={() => void refresh().then((ok) => setNotice(ok ? '' : 'The gallery could not be refreshed.'))} disabled={restoring}>{restoring ? 'Refreshing…' : 'Refresh gallery'}</button>
        </div>
        {visibleCrafts.length === 0 ? (
          <div className="workshop-empty"><Box size={29} strokeWidth={1.4} />
            {galleryScope === 'shared' ? <><h3>No shared pieces yet</h3><p>Pieces appear here when players share them.</p></> :
              <><h3>Your gallery is empty</h3><p>Pieces appear here after you save them from the worktable.</p><button className="workshop-primary" type="button" onClick={() => changeTab('bench')}>Open worktable</button></>}
          </div>
        ) : <div className="workshop-items">{visibleCrafts.map((craft) => (
          <button className="workshop-gallery-item" type="button" key={craft.id} onClick={() => void openCraft(craft)}>
            <CraftThumbnail craft={craft} />
            <span className="workshop-gallery-item-label"><strong>{craft.title}</strong><small>{materialNames[craft.material]} · {galleryScope === 'shared' ? (craft.ownerName ?? 'Explorer') : craft.visibility === 'private' ? 'Private' : 'Shared'}</small></span>
          </button>
        ))}</div>}
      </section>
    ) : (
      <div className="workshop-grid">
        <div className="workshop-main">
          <section className="workshop-stage" aria-label="Sculpting worktable">
            <div className="workshop-stage-head">
              <div><p>Worktable</p><h3>{saved.title.trim() || 'Untitled piece'}</h3></div>
              <div className="workshop-modes" aria-label="Interaction mode">
                <button type="button" aria-pressed={mode === 'sculpt'} onClick={() => setMode('sculpt')}><Hand size={15} /> Sculpt</button>
                <button type="button" aria-pressed={mode === 'rotate'} onClick={() => setMode('rotate')}><Axis3D size={15} /> Rotate</button>
              </div>
            </div>
            <Bench volume={volume} material={draft.material} brush={brush} radius={radius} mode={mode}
              view={view} onView={onView} onStroke={onStroke} leftHanded={saved.leftHanded}
              reducedMotion={saved.still || motionLocked} readOnly={saving || limitReached} />
            <div className="workshop-stage-foot">
              <span>{mode === 'rotate' ? 'Drag to turn the worktable' : 'Drag over the piece to sculpt'}</span>
              <CameraTools view={view} onView={onView} />
            </div>
          </section>
          <div className="workshop-history">
            <div>
              <button className="workshop-secondary" type="button" onClick={undo} disabled={saving || !draft.operations.length}><Undo2 size={17} /> Undo</button>
              <button className="workshop-secondary" type="button" onClick={redoStroke} disabled={saving || !redo.length}><Redo2 size={17} /> Redo</button>
            </div>
            <small>{draft.operations.length} {draft.operations.length === 1 ? 'stroke' : 'strokes'}{saved.savedAt && (storedAt === saved.savedAt ? ' · Draft saved on this device' : ' · Draft stored in this tab only')}</small>
          </div>
          {limitReached && <p className="workshop-limit">This draft has reached its stroke limit. Undo a stroke or save the piece.</p>}
          <details className="workshop-precise">
            <summary>Precise brush controls</summary>
            <div className="workshop-precise-grid">
              {axisNames.map((axis, index) => <label key={axis}>{axis}<input type="number" min={0} max={GRID - 1} step={1}
                value={point[index]} onChange={(event) => setPoint((current) => current.map((position, coordinate) =>
                  index === coordinate ? bounded(Math.trunc(event.target.valueAsNumber || 0), 0, GRID - 1) : position) as Point)} /></label>)}
              <button type="button" className="workshop-secondary" disabled={saving || limitReached}
                onClick={() => onStroke({ tool: brush, radius, points: [point] })}>Apply brush</button>
            </div>
            <div className="workshop-preferences">
              <label><input type="checkbox" checked={saved.leftHanded} onChange={(event) => edit({ leftHanded: event.target.checked })} /> Left-handed tools</label>
              <label><input type="checkbox" checked={saved.still || motionLocked} disabled={motionLocked} onChange={(event) => edit({ still: event.target.checked })} /> Reduce motion</label>
            </div>
          </details>
        </div>
        <aside className="workshop-panel" aria-label="Materials and tools">
          <section>
            <div className="workshop-panel-heading"><h3>Materials</h3><button className="workshop-link" type="button" disabled={restoring} onClick={() => void refresh().then((ok) => setNotice(ok ? '' : 'Materials could not be refreshed.'))}>{restoring ? 'Refreshing…' : 'Refresh'}</button></div>
            <div className="workshop-materials">
              {MATERIALS.map((id) => <button type="button" key={id} aria-pressed={id === draft.material} disabled={saving || Boolean(saved.target && id !== draft.material)}
                onClick={() => edit({ draft: { ...draft, material: id } })}>
                <span className="workshop-swatch" style={{ background: materialSwatch[id] }} />
                <span>{materialNames[id]}</span><strong>{inventory?.find((item) => item.id === id)?.quantity ?? '—'}</strong>
              </button>)}
            </div>
          </section>
          <section>
            <h3>Blank</h3>
            <div className="workshop-blanks">{blanks.map(({ id, name, icon: Icon }) => <button key={id} type="button" aria-pressed={id === draft.primitive} disabled={saving}
              onClick={() => chooseBlank(id)}><Icon size={17} />{name}</button>)}</div>
            {confirmBlank && <div className="workshop-confirm"><p>Replace this draft’s strokes with a fresh {confirmBlank}?</p><div>
              <button type="button" className="workshop-primary" onClick={() => placeBlank(confirmBlank)}>Replace blank</button>
              <button type="button" className="workshop-secondary" onClick={() => setConfirmBlank(null)}>Cancel</button>
            </div></div>}
          </section>
          <section>
            <h3>Tools</h3>
            <div className="workshop-brushes">{brushes.map(({ id, name, icon: Icon }) => <button key={id} type="button" aria-pressed={id === brush}
              onClick={() => { setMode('sculpt'); setBrush(id); }}><Icon size={17} />{name}</button>)}</div>
            <p className="workshop-caption">{tool.description}</p>
            <label className="workshop-slider"><span>Brush size</span><input type="range" min={1} max={8} step={1} value={radius} onChange={(event) => setRadius(Number(event.target.value))} /><output>{radius}</output></label>
          </section>
          <form onSubmit={(event) => { event.preventDefault(); void finalize(); }}>
            <label className="workshop-title-label">Piece name<input type="text" placeholder="Name your piece" maxLength={TITLE_LIMIT * 2} value={saved.title} disabled={saving}
              onChange={(event) => edit({ title: trimToTitleLimit(event.target.value) })} /></label>
            <p className="workshop-cost">{recipe ? `Cost: ${cost.map(([id, required]) => `${required} ${materialNames[id].toLowerCase()}`).join(', ')}` : 'Connect to load the recipe.'}
              {recipe && !canAfford && <span>Collect more material to save.</span>}</p>
            <button type="submit" className="workshop-primary workshop-save" disabled={saving || !canAfford || alreadySaved}><Save size={17} />{saving ? 'Saving…' : alreadySaved ? 'Piece saved' : saved.target ? 'Save private version' : 'Save private piece'}</button>
            {saved.target && <button type="button" className="workshop-link workshop-save-as" disabled={saving} onClick={() => edit({ target: undefined })}>Save as a separate piece</button>}
          </form>
        </aside>
      </div>
    )}
  </article>;
}

export default function Workshop(props: WorkshopProps) {
  return <WorkshopSession key={props.playerId} {...props} />;
}
