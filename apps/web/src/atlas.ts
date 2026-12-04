import { ApiError, type Request, isDemo, mutation } from './api';
import { areaNear, findPosition, sameBand, type LiveArea, type LiveMapStatus } from './live-location';
import { advanceDemoWalk, createDemoWalk, type DemoKey } from './demo-walk';
import { deviceId, readLocal, removeLocal, saveLocal } from './storage';

export type Position = [number, number];
export type Bounds = [number, number, number, number];
export type Cell = { cellId: string; pilotId: string; boundary: Position[]; discoveredAt: string; revision: number };
export type Feature = { id: string; properties: { kind: string; name?: string; height?: number; width?: number; cellId: string }; geometry: { type: string; coordinates: Position[] | Position[][] | Position[][][] } };
export type Player = { playerId: string; displayName: string; consentEpoch: number };
export type Pilot = { id: string; name: string; bbox: Bounds; resolution: number; styleVersion: string; source?: 'osm' | 'fixture' | 'curated' };

type Point = { elapsedMs: number; lat: number; lng: number; horizontalAccuracyM: number };
type Sample = Point & { seq: number; capturedAt: string; source: 'fixture' | 'native' };
type Trace = { walk: Point[]; gathering?: Point[]; firstRevealSeq: number };
type Lease = { sessionId: string; deviceId: string; consentEpoch: number; startedAt: string; captureUntil: string; uploadUntil: string };
type Walk = Lease & { source: Sample['source']; lastSequence: number; closing?: 'ended' | 'paused' | 'expired'; closingKey?: string; initialCount: number; fixtureStep: number; route: 'walk' | 'gathering' | 'keyboard' };
type Receipt = { watermark: number; discoveries: Cell[]; results: { status: string; reason?: string }[] };
type Saved = { player: Player; pilot: Pilot; liveArea?: LiveArea; channels?: Pilot[]; demoPlayer?: Position; cells: Cell[]; features: Feature[]; cursor?: string; walk?: Walk; queue: Sample[]; retry: Sample[]; retryLease?: Lease; trace?: Trace; pendingWithdrawal?: string; startKey?: string };
export type AtlasState = Partial<Saved> & {
  queue: Sample[]; retry: Sample[]; cells: Cell[]; features: Feature[];
  accuracy?: number;
  busy: boolean; offline: boolean; simulatedOffline: boolean; status: string; notice: string; updated: number;
};

const empty: AtlasState = { queue: [], retry: [], cells: [], features: [], busy: false, offline: !navigator.onLine, simulatedOffline: false, status: 'Ready to explore', notice: '', updated: 0 };

export class BrowserAtlas {
  private state: AtlasState = empty;
  private readonly listeners = new Set<() => void>();
  private request?: Request;
  private cacheKey?: string;
  private watch?: number;
  private demoFrame?: number;
  private readonly demoKeys = new Set<DemoKey>();
  private fixture?: Trace;
  private locationClock?: { browserTime: number; referenceMs: number; lastElapsed: number };
  private attached = false;
  private onExpired?: () => void;
  private sampleWrites = Promise.resolve();
  private localWrites = Promise.resolve();
  private withdrawalRequested = false;
  private nextLiveArea?: LiveArea;
  private loadingLiveArea?: LiveArea;
  private regionRequest?: AbortController;
  private featuresPending = false;

  get = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<AtlasState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private save(change?: (current: AtlasState) => Partial<AtlasState>) {
    const operation = this.localWrites.then(async () => {
      const patch = change?.(this.state);
      const { player, pilot, liveArea, channels, demoPlayer, cells, features, cursor, walk, queue, retry, retryLease, trace, pendingWithdrawal, startKey } =
        { ...this.state, ...patch };
      if (this.cacheKey) {
        await saveLocal(this.cacheKey, { player, pilot, liveArea, channels, demoPlayer, cells, features, cursor, walk, queue, retry, retryLease, trace, pendingWithdrawal, startKey });
      }
      if (patch) this.set(patch);
    });
    this.localWrites = operation.catch(() => undefined);
    return operation;
  }

  private async run(action: () => Promise<void>, quiet = false) {
    if (this.state.busy) return;
    this.set({ busy: true, ...(quiet ? {} : { notice: '' }) });
    try { await action(); }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        this.onExpired?.();
      } else if (error instanceof ApiError && ['walk_expired', 'consent_changed', 'walk_not_found'].includes(error.code)) {
        this.stopLocation();
        this.stopKeyboard();
        this.set({ queue: [], retry: [], walk: undefined, demoPlayer: undefined, status: error.code === 'consent_changed' ? 'Location consent changed' : 'Walk expired', notice: error.message });
        if (error.code === 'consent_changed') {
          try { this.set({ player: await this.request!<Player>('/me') }); } catch { /* refresh on reconnect */ }
        }
        await this.save();
      } else if (error instanceof ApiError) {
        this.set({ notice: error.message, offline: error.status >= 500 || error.status === 429 });
      } else {
        this.set({ offline: !navigator.onLine || error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'),
          notice: error instanceof Error ? error.message : 'The atlas could not finish that action.' });
      }
    } finally {
      this.set({ busy: false });
      if (this.withdrawalRequested) void this.withdraw();
    }
  }

  async attach(request: Request, identityKey: string, onExpired: () => void) {
    this.request = request;
    this.onExpired = onExpired;
    this.cacheKey = `account:${identityKey}`;
    const saved = await readLocal<Saved>(this.cacheKey).catch(() => undefined);
    if (saved) {
      const now = Date.now();
      const leaseExpired = saved.walk && Date.parse(saved.walk.uploadUntil) < now;
      const restored = leaseExpired ? undefined : saved.walk;
      const paused = restored && (restored.source === 'native' || restored.route === 'keyboard') && !restored.closing;
      const walk = paused ? { ...restored, closing: 'paused' as const, closingKey: crypto.randomUUID() } : restored;
      this.set({ ...saved, walk, ...(leaseExpired ? { queue: [], retry: [], demoPlayer: undefined } : {}), notice: '',
        status: paused ? 'Walk paused' : walk ? 'Walk restored' : 'Ready to explore' });
      this.fixture = saved.trace;
    }
    const offline = !navigator.onLine;
    this.set({ offline });
    this.attached = true;
    if (offline && saved) return;
    try {
      const [player, { pilots }] = await Promise.all([request<Player>('/me'), request<{ pilots: Pilot[] }>('/pilots')]);
      if (!pilots.length) throw new Error('No exploration district is available.');
      if (saved && saved.player.playerId !== player.playerId) {
        await removeLocal(this.cacheKey);
        this.set(empty);
      } else if (saved && saved.player.consentEpoch !== player.consentEpoch) {
        this.set({ walk: undefined, queue: [], retry: [], demoPlayer: undefined, pendingWithdrawal: undefined, status: 'Location consent changed' });
      }
      const defaultPilot = pilots.find((item) => item.source !== 'osm') ?? pilots[0];
      const listedPilot = pilots.find((item) => item.id === this.state.pilot?.id) ?? defaultPilot;
      const area = this.state.liveArea;
      const pilot = listedPilot.source === 'osm' && area ? { ...listedPilot, bbox: area.bounds } : listedPilot;
      if (this.state.pilot?.id !== pilot.id || this.state.pilot?.styleVersion !== pilot.styleVersion) {
        this.set({ cells: [], features: [], cursor: undefined });
      }
      this.set({ player, pilot, channels: pilots });
      if (area?.map.status === 'loading') {
        this.set({ liveArea: { ...area, map: { ...area.map, status: 'not_loaded' } } });
      }
      const withdrawal = await readLocal<string>(`withdraw:${identityKey}`).catch(() => undefined);
      if (withdrawal) this.set({ pendingWithdrawal: withdrawal });
      await this.reconcile();
      if (withdrawal && !this.state.pendingWithdrawal) await removeLocal(`withdraw:${identityKey}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      else if (saved) this.set({ offline: true, notice: 'Using the atlas saved on this browser.' });
      else throw error;
    }
  }

  detach() {
    this.attached = false;
    this.onExpired = undefined;
    this.regionRequest?.abort();
    this.regionRequest = undefined;
    this.loadingLiveArea = undefined;
    this.nextLiveArea = undefined;
    this.featuresPending = false;
    this.stopKeyboard();
    this.stopLocation();
    this.request = undefined;
  }

  private unavailable() { return this.state.offline || this.state.simulatedOffline; }

  private async reconcile() {
    if (!this.request || !this.state.pilot) return;
    if (this.state.pendingWithdrawal) {
      const response = await this.request<{ consentEpoch: number }>('/privacy/location:withdraw', {
        method: 'POST', body: '{}', headers: { 'Idempotency-Key': this.state.pendingWithdrawal },
      });
      if (this.cacheKey) await removeLocal(this.cacheKey.replace('account:', 'withdraw:'));
      this.set({ pendingWithdrawal: undefined, player: { ...this.state.player!, consentEpoch: response.consentEpoch } });
    }
    if (isDemo && !this.fixture) {
      this.fixture = await this.request<Trace>('/fixtures/walks').catch((error) => {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return undefined;
        throw error;
      });
      this.set({ trace: this.fixture });
    }
    await this.flush();
    const area = this.nextLiveArea;
    if (area && this.state.pilot.source === 'osm' && !this.withdrawalRequested) {
      this.nextLiveArea = undefined;
      await this.activateArea(area);
    }
    await this.refresh();
  }

  private async refresh(force = false) {
    const pilot = this.state.pilot!;
    if (pilot.source === 'osm' && !this.state.liveArea) return;
    this.featuresPending = false;
    const query = new URLSearchParams({ pilot: pilot.id, bbox: pilot.bbox.join(',') });
    let cursor = force ? undefined : this.state.cursor;
    const visible = new Map(this.state.cells.map((cell) => [cell.cellId, cell]));
    if (cursor) {
      try {
        let more = true;
        while (more) {
          const delta: { cells: Cell[]; cursor: string; hasMore: boolean } = await this.request!(`/exploration/changes?cursor=${encodeURIComponent(cursor!)}`);
          cursor = delta.cursor;
          more = delta.hasMore;
          for (const cell of delta.cells) {
            if (cell.pilotId === pilot.id && intersectsView(cell.boundary, pilot.bbox)) visible.set(cell.cellId, cell);
          }
        }
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 410) throw error;
        cursor = undefined;
      }
    }
    if (!cursor) {
      visible.clear();
      let nextPageToken: string | null = null;
      do {
        const page: { cells: Cell[]; cursor: string; nextPageToken: string | null } = await this.request!(
          `/exploration/cells?${query}${nextPageToken ? `&pageToken=${encodeURIComponent(nextPageToken)}` : ''}`,
        );
        for (const cell of page.cells) visible.set(cell.cellId, cell);
        cursor = page.cursor;
        nextPageToken = page.nextPageToken;
      } while (nextPageToken);
    }
    const geography = await this.request!<{ features: Feature[] }>(`/map/features?${query}&zoom=16`);
    this.set({ cursor, cells: [...visible.values()], features: geography.features, offline: false });
    await this.save();
  }

  reload = () => this.run(async () => {
    await this.refresh(true);
    this.set({ notice: 'Your map was restored from the server.' });
  });

  selectPilot = (kind: 'real' | 'demo') => this.run(async () => {
    if (this.state.walk) return;
    const selected = this.state.channels?.find((pilot) => kind === 'real' ? pilot.source === 'osm' : pilot.source !== 'osm');
    if (!selected || selected.id === this.state.pilot?.id) return;
    this.featuresPending = false;
    const area = this.state.liveArea;
    const pilot = selected.source === 'osm' && area ? { ...selected, bbox: area.bounds } : selected;
    await this.save(() => ({ pilot, cells: [], features: [], cursor: undefined, retry: [], retryLease: undefined,
      startKey: undefined, accuracy: undefined, demoPlayer: undefined, status: 'Ready to explore' }));
    if (!this.unavailable()) await this.refresh(true);
  });

  start = (source: Sample['source'], route: Walk['route'] = 'walk') =>
    this.run(() => this.beginWalk(source, route));

  startReal = () => this.run(async () => {
    if (this.state.walk || this.unavailable() || !this.state.player) return;
    if (!this.state.channels?.some((pilot) => pilot.source === 'osm')) {
      throw new Error('The real-world atlas is unavailable on this server.');
    }
    this.set({ status: 'Finding your location' });
    const fix = await findPosition().catch((error: unknown) => {
      this.set({ status: 'Location unavailable', accuracy: undefined });
      throw error;
    });
    const { latitude, longitude, accuracy } = fix.coords;
    const area = areaNear(latitude, longitude);
    if (!area) {
      this.set({ status: 'Outside map coverage' });
      throw new Error('Your location is outside the map coverage.');
    }
    this.set({ accuracy, status: accuracy > 25 ? 'Waiting for a precise fix' : 'Location ready' });
    if (!Number.isFinite(accuracy) || accuracy > 1500) {
      throw new Error('The browser location is too approximate to find your area. Try again with a more precise device location.');
    }
    const previous = this.state.liveArea;
    const keepMap = sameBand(previous, area) && previous?.map.status === 'ready' &&
      previous.map.fetchedAt && Date.now() - Date.parse(previous.map.fetchedAt) < 86400000;
    const liveArea = keepMap && previous ? { ...area, map: previous.map } : area;
    await this.activateArea(liveArea);
    this.loadRegion(liveArea);
    await this.beginWalk('native', 'walk');
    await this.refresh(true);
  });

  retryRegion = () => {
    const area = this.state.liveArea;
    if (area && !this.unavailable()) this.loadRegion(area);
  };

  private async activateArea(area: LiveArea) {
    const listed = this.state.channels?.find((pilot) => pilot.source === 'osm');
    if (!listed) return;
    const switched = this.state.pilot?.id !== listed.id;
    const changed = switched || !sameBand(this.state.liveArea, area);
    await this.save(() => ({
      pilot: { ...listed, bbox: area.bounds }, liveArea: area,
      ...(changed ? { cells: [], features: [], cursor: undefined } : {}),
      ...(switched ? { startKey: undefined, retry: [], retryLease: undefined } : {}),
    }));
  }

  private loadRegion(area: LiveArea) {
    if (!this.request || sameBand(this.loadingLiveArea, area)) return;
    this.regionRequest?.abort();
    const controller = new AbortController();
    this.regionRequest = controller;
    this.loadingLiveArea = area;
    const activeArea = () => this.regionRequest === controller && this.attached &&
      this.state.pilot?.source === 'osm' && sameBand(this.state.liveArea, area);
    if (activeArea()) this.set({ liveArea: { ...this.state.liveArea!, map: { ...area.map, status: 'loading' } } });
    void this.request<{ map: LiveMapStatus }>('/map/real-region', {
      method: 'POST', body: JSON.stringify(area.band),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(65_000)]),
    }).then(async ({ map }) => {
      if (!activeArea()) return;
      await this.save((current) => current.pilot?.source === 'osm' && sameBand(current.liveArea, area)
        ? { liveArea: { ...current.liveArea!, map } } : {});
      if (activeArea() && map.status === 'ready') { this.featuresPending = true; this.sync(); }
    }).catch(async (error: unknown) => {
      if (!activeArea() || controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) this.onExpired?.();
      else await this.save((current) => current.pilot?.source === 'osm' && sameBand(current.liveArea, area)
        ? { liveArea: { ...current.liveArea!, map: { ...area.map, status: 'unavailable' } } } : {}).catch(() => undefined);
    }).finally(() => {
      if (this.regionRequest === controller) {
        this.regionRequest = undefined;
        this.loadingLiveArea = undefined;
      }
    });
  }

  private async beginWalk(source: Sample['source'], route: Walk['route']) {
    if (this.state.walk || this.unavailable() || !this.state.player) return;
    if (source === 'native' && !navigator.geolocation) throw new Error('Location is unavailable in this browser.');
    if (source === 'fixture' && !this.fixture) throw new Error('The district fixture is unavailable.');
    const keyboard = route === 'keyboard';
    if (keyboard && (!isDemo || source !== 'fixture' || this.state.pilot?.source !== 'fixture' || !this.fixture?.walk[0])) {
      throw new Error('Keyboard walking is available in Willowmere demo.');
    }
    const resume = keyboard && this.state.status === 'Walk paused' ? this.state.demoPlayer : undefined;
    const startKey = this.state.startKey ?? crypto.randomUUID();
    this.set({ startKey });
    await this.save();
    const lease = await this.request!<Lease>('/walks', {
      method: 'POST', headers: { 'Idempotency-Key': startKey }, body: JSON.stringify({
        pilotId: this.state.pilot!.id, deviceId: deviceId(), consentEpoch: this.state.player.consentEpoch, source,
      }),
    });
    this.set({ startKey: undefined, retry: [], retryLease: undefined, queue: [], demoPlayer: resume,
      status: keyboard ? 'Keyboard walk active' : source === 'fixture' ? 'Recording fixture walk' : 'Finding a precise fix',
      walk: { ...lease, source, route, lastSequence: 0, initialCount: this.state.cells.length, fixtureStep: 0 } });
    await this.save();
    if ((source === 'native' || keyboard) && !this.withdrawalRequested) {
      if (document.hidden) {
        await this.save((current) => ({
          walk: { ...current.walk!, closing: 'paused', closingKey: crypto.randomUUID() }, status: 'Walk paused',
        }));
        await this.flush();
      } else if (keyboard) this.startKeyboard(lease, resume);
      else this.startLocation();
    }
  }

  setDemoKey = (key: DemoKey, pressed: boolean) => {
    if (!pressed) this.demoKeys.delete(key);
    else if (this.demoFrame !== undefined && !this.state.walk?.closing) this.demoKeys.add(key);
  };

  releaseDemoKeys = () => this.demoKeys.clear();

  private stopKeyboard() {
    if (this.demoFrame !== undefined) cancelAnimationFrame(this.demoFrame);
    this.demoFrame = undefined;
    this.releaseDemoKeys();
  }

  private startKeyboard(lease: Lease, resume?: Position) {
    const origin = resume ? { lng: resume[0], lat: resume[1] } : this.fixture!.walk[0];
    let demo = createDemoWalk(origin, lease.startedAt, this.state.pilot!.bbox, lease.captureUntil);
    let frameAt = performance.now();
    const tick = (now: number) => {
      if (this.state.walk?.sessionId !== lease.sessionId || this.state.walk.closing || this.withdrawalRequested) {
        this.stopKeyboard();
        return;
      }
      const elapsed = Math.min(100, Math.max(0, now - frameAt)) * 2;
      frameAt = now;
      if (demo.elapsedMs >= demo.durationMs || Date.now() >= Date.parse(lease.captureUntil)) {
        if (!this.state.busy) void this.stop('expired');
        else this.demoFrame = requestAnimationFrame(tick);
        return;
      }
      if (this.state.queue.length >= 600) {
        this.releaseDemoKeys();
        if (this.state.status !== 'Queue full') this.set({ status: 'Queue full' });
      } else {
        const next = advanceDemoWalk(demo, demo.elapsedMs + elapsed, this.demoKeys);
        demo = next.walk;
        const { lng, lat } = demo.position;
        const marker = this.state.demoPlayer;
        if (!marker || marker[0] !== lng || marker[1] !== lat) this.set({ demoPlayer: [lng, lat] });
        if (this.state.status === 'Queue full') this.set({ status: 'Keyboard walk active' });
        if (next.samples.length) {
          this.sampleWrites = this.sampleWrites.then(async () => {
            if (this.state.walk?.sessionId !== lease.sessionId) return;
            await this.enqueue(next.samples);
            this.sync();
          }).catch((error: unknown) => {
            this.stopKeyboard();
            this.set({ status: 'Keyboard movement stopped',
              notice: error instanceof Error ? error.message : 'Local capture storage is unavailable.' });
          });
        }
      }
      this.demoFrame = requestAnimationFrame(tick);
    };
    this.demoFrame = requestAnimationFrame(tick);
  }

  private startLocation() {
    const walk = this.state.walk!;
    const referenceMs = Date.parse(walk.startedAt);
    this.locationClock = { referenceMs, browserTime: performance.now() - Math.max(0, Date.now() - referenceMs), lastElapsed: -10000 };
    this.watch = navigator.geolocation.watchPosition(
      (fix) => {
        this.sampleWrites = this.sampleWrites.then(async () => {
          if (!this.attached || this.watch === undefined || !this.state.walk || !this.locationClock) return;
          const elapsedMs = Math.round(performance.now() - this.locationClock.browserTime);
          if (Date.now() >= Date.parse(walk.captureUntil)) { void this.stop('expired'); return; }
          if (this.state.queue.length >= 600) { this.stopLocation(); this.set({ status: 'Queue full' }); return; }
          if (elapsedMs - this.locationClock.lastElapsed < 5000) return;
          this.locationClock.lastElapsed = elapsedMs;
          const seq = this.state.walk.lastSequence + 1;
          const { latitude: lat, longitude: lng, accuracy: horizontalAccuracyM } = fix.coords;
          if (this.state.pilot?.source === 'osm' && horizontalAccuracyM <= 100) {
            const area = areaNear(lat, lng);
            if (area) this.nextLiveArea = sameBand(this.state.liveArea, area) ? undefined : area;
          }
          await this.enqueue([{ seq, elapsedMs, lat, lng, horizontalAccuracyM, source: 'native',
            capturedAt: new Date(this.locationClock.referenceMs + elapsedMs).toISOString() }]);
          if (this.state.walk && !this.state.walk.closing) {
            this.set({ accuracy: horizontalAccuracyM,
              status: horizontalAccuracyM > 25 ? 'Waiting for a precise fix' : 'Recording your walk' });
          }
        }).catch((error: unknown) => {
          this.stopLocation();
          this.set({ notice: error instanceof Error ? error.message : 'Local capture storage is unavailable.' });
        });
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) void this.withdraw();
        else this.set({ status: 'Waiting for a precise fix', notice: error.message });
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
    );
  }

  private stopLocation() {
    if (this.watch !== undefined) navigator.geolocation.clearWatch(this.watch);
    this.watch = undefined;
    this.locationClock = undefined;
  }

  private enqueue(samples: Sample[], fixtureStep?: number) {
    return this.save((current) => {
      const walk = current.walk;
      if (!walk || walk.closing || this.withdrawalRequested) return {};
      return {
        queue: [...current.queue, ...samples],
        walk: { ...walk, lastSequence: samples.at(-1)!.seq, fixtureStep: fixtureStep ?? walk.fixtureStep },
      };
    });
  }

  replay = () => this.run(async () => {
    const walk = this.state.walk;
    if (!walk || walk.source !== 'fixture' || walk.route === 'keyboard' || walk.closing || !this.fixture) return;
    const points = this.fixture[walk.route] ?? this.fixture.walk;
    const end = walk.fixtureStep === 0 ? this.fixture.firstRevealSeq : points.length;
    if (end <= walk.lastSequence) return;
    const samples = points.slice(walk.lastSequence, end).map((point, index): Sample => ({
      ...point, seq: walk.lastSequence + index + 1, source: 'fixture',
      capturedAt: new Date(Date.parse(walk.startedAt) + point.elapsedMs).toISOString(),
    }));
    await this.enqueue(samples, end >= points.length ? 2 : 1);
    if (!this.unavailable()) { await this.flush(); await this.refresh(); }
  });

  private postSamples(lease: Lease, samples: Sample[]) {
    return this.request!<Receipt>(`/walks/${lease.sessionId}/samples:batch`, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, deviceId: lease.deviceId, consentEpoch: lease.consentEpoch, samples }),
    });
  }

  private async flush() {
    const walk = this.state.walk;
    if (!walk) return;
    while (this.state.queue.length && !this.withdrawalRequested) {
      const samples = this.state.queue.slice(0, 100);
      const receipt = await this.postSamples(walk, samples);
      await this.save((current) => ({
        queue: current.queue.filter((sample) => sample.seq > receipt.watermark),
        retry: walk.source === 'fixture' ? samples : [], retryLease: walk.source === 'fixture' ? walk : undefined,
      }));
      if (receipt.discoveries.length) {
        this.set({ notice: this.state.cells.length ? `${receipt.discoveries.length} new ${receipt.discoveries.length === 1 ? 'cell' : 'cells'} confirmed` : 'Your first cell is revealed.',
          updated: this.state.updated + 1 });
      } else if (receipt.results.some((result) => result.reason === 'outside_pilot')) {
        this.set({ status: 'Outside district coverage' });
      } else if (walk.route === 'keyboard' && this.state.status === 'Outside district coverage' &&
          receipt.results.some((result) => result.status === 'valid')) {
        this.set({ status: 'Keyboard walk active' });
      }
      if (receipt.watermark < samples[0].seq) break;
    }
    if (!this.withdrawalRequested && this.state.walk?.closing && !this.state.queue.length) {
      const closing = this.state.walk;
      await mutation(this.request!, `/walks/${closing.sessionId}/end`, {
        deviceId: closing.deviceId, consentEpoch: closing.consentEpoch, lastSeq: closing.lastSequence,
      }, 'POST', closing.closingKey);
      this.set({ walk: undefined, demoPlayer: closing.closing === 'paused' ? this.state.demoPlayer : undefined,
        status: closing.closing === 'paused' ? 'Walk paused' : closing.closing === 'expired' ? 'Walk expired' : 'Walk ended',
        updated: this.state.updated + 1 });
      await this.save();
    }
  }

  retry = () => this.run(async () => {
    if (!this.state.retryLease || !this.state.retry.length || this.unavailable()) return;
    const receipt = await this.postSamples(this.state.retryLease, this.state.retry);
    const repeated = receipt.results.filter((result) => result.status === 'already_processed').length;
    await this.refresh();
    this.set({ notice: `${repeated} samples already processed. Your discoveries are unchanged.` });
  });

  stop = (state: 'ended' | 'paused' | 'expired' = 'ended') => this.run(async () => {
    this.stopKeyboard();
    await this.sampleWrites;
    const walk = this.state.walk;
    if (!walk) return;
    this.stopLocation();
    this.set({ walk: { ...walk, closing: state, closingKey: walk.closingKey ?? crypto.randomUUID() },
      status: state === 'paused' ? 'Walk paused' : state === 'expired' ? 'Walk expired' : 'Walk ended' });
    await this.save();
    if (!this.unavailable()) { await this.flush(); await this.refresh(); }
  });

  simulateOffline = () => { if (!this.state.busy) this.set({ simulatedOffline: true, notice: '' }); };
  reconnect = () => this.run(async () => {
    this.set({ simulatedOffline: false, offline: !navigator.onLine });
    if (navigator.onLine) await this.reconcile();
  });

  sync = () => {
    if (!this.attached || this.state.busy || this.state.simulatedOffline || document.hidden) return;
    if (!navigator.onLine) { this.set({ offline: true }); return; }
    if (this.state.offline || this.state.queue.length || this.state.walk?.closing || this.state.pendingWithdrawal || this.featuresPending) {
      void this.run(() => this.reconcile(), true);
    }
  };

  background = () => {
    const walk = this.state.walk;
    if (document.hidden && walk && (walk.source === 'native' || walk.route === 'keyboard') && !walk.closing) {
      this.stopKeyboard();
      this.stopLocation();
      if (this.state.busy) {
        this.set({ walk: { ...walk, closing: 'paused', closingKey: crypto.randomUUID() }, status: 'Walk paused' });
        void this.save();
      } else void this.stop('paused');
    } else this.sync();
  };

  withdraw = () => {
    this.stopKeyboard();
    this.stopLocation();
    if (this.state.busy) {
      this.withdrawalRequested = true;
      return Promise.resolve();
    }
    this.withdrawalRequested = false;
    return this.run(async () => {
      await this.sampleWrites;
      await this.save((current) => ({
        walk: undefined, queue: [], retry: [], retryLease: undefined, startKey: undefined, accuracy: undefined, demoPlayer: undefined,
        status: 'Location permission withdrawn', pendingWithdrawal: current.pendingWithdrawal ?? crypto.randomUUID(),
      }));
      if (!this.unavailable()) await this.reconcile();
    });
  };

  async signOut(identityKey: string, deleted = false) {
    this.stopKeyboard();
    this.stopLocation();
    if (!deleted && (this.state.walk || this.state.pendingWithdrawal)) {
      const key = this.state.pendingWithdrawal ?? crypto.randomUUID();
      await saveLocal(`withdraw:${identityKey}`, key);
      if (!this.unavailable()) {
        try {
          await mutation(this.request!, '/privacy/location:withdraw', {}, 'POST', key);
          await removeLocal(`withdraw:${identityKey}`);
        } catch { /* Send this account's pending withdrawal when it reconnects. */ }
      }
    }
    this.detach();
    if (deleted) await removeLocal(`withdraw:${identityKey}`);
    await this.sampleWrites;
    if (this.cacheKey) await removeLocal(this.cacheKey);
    this.fixture = undefined;
    this.cacheKey = undefined;
    this.state = empty;
    this.set({ status: 'Ready to explore' });
  }
}

function intersectsView(points: Position[], [west, south, east, north]: Bounds) {
  const longitude = points.map(([lng]) => lng);
  const latitude = points.map(([, lat]) => lat);
  return Math.max(...longitude) >= west && Math.min(...longitude) <= east &&
    Math.max(...latitude) >= south && Math.min(...latitude) <= north;
}
