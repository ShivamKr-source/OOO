import { useEffect, useState } from 'react';
import { ArrowDownRight, ArrowRight, CloudOff, Compass, Footprints, Globe, Hexagon, Keyboard, LocateFixed, MapPin, Pause, RefreshCcw, ShieldCheck, Square, TreePine } from 'lucide-react';
import { AtlasMap } from './Map';
import type { AtlasState, Bounds, BrowserAtlas } from './atlas';
import type { Progress } from './content';
import { isDemo, isPhonePreview } from './api';
import type { DemoKey } from './demo-walk';

const demoKeys = new Set<string>(['w', 'a', 's', 'd']);
const emptyView: Bounds = [-.009, -.009, .009, .009];

export function Explore({ atlas, state, progress }: { atlas: BrowserAtlas; state: AtlasState; progress?: Progress }) {
  const [consent, setConsent] = useState<'real' | 'district'>();
  const walk = state.walk;
  const offline = state.offline || state.simulatedOffline;
  const count = state.cells.length;
  const active = walk && !walk.closing;
  const real = state.pilot?.source === 'osm';
  const liveAvailable = Boolean(state.channels?.some((item) => item.source === 'osm'));
  const demo = state.pilot?.source === 'fixture' && isDemo && Boolean(state.trace);
  const keyboard = Boolean(demo && active && walk?.route === 'keyboard');
  const showModes = liveAvailable && state.channels?.some((item) => item.source !== 'osm');
  const live = state.liveArea;
  const hasContours = real && state.features.some(({ properties }) => properties.kind === 'contour');
  const mapDate = live?.map.observedAt
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(live.map.observedAt)) : undefined;
  const mapCredits = live?.map.attributions?.length ? live.map.attributions : [
    { label: live?.map.attribution ?? '© OpenStreetMap contributors',
      url: live?.map.attributionUrl ?? 'https://www.openstreetmap.org/copyright' },
  ];
  useEffect(() => {
    if (!keyboard) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const target = event.target;
      if (!demoKeys.has(key) || event.ctrlKey || event.altKey || event.metaKey ||
          (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, select, textarea')))) return;
      event.preventDefault();
      atlas.setDemoKey(key as DemoKey, true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (demoKeys.has(key)) atlas.setDemoKey(key as DemoKey, false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', atlas.releaseDemoKeys);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', atlas.releaseDemoKeys);
      atlas.releaseDemoKeys();
    };
  }, [atlas, keyboard]);

  return <>
    <div className="page-heading">
      <div><div className="eyebrow"><Compass size={15}/> The personal atlas</div><h1>Explore<span>.</span></h1>
      <p>Find out what lies just beyond the fog.</p></div>
      {showModes ? <div className="atlas-modes" role="group" aria-label="Map mode">
        <button type="button" aria-pressed={real} disabled={Boolean(walk) || state.busy || offline} onClick={() => atlas.selectPilot('real')}><Globe size={16}/> Real world</button>
        <button type="button" aria-pressed={!real} disabled={Boolean(walk) || state.busy || offline} onClick={() => atlas.selectPilot('demo')}><MapPin size={16}/> {isDemo ? 'Willowmere demo' : 'Pilot district'}</button>
      </div> : <div className="district-pill"><MapPin size={17}/><span>{state.pilot?.name ?? 'Loading district'}</span></div>}
    </div>

    {state.pilot && <div className="explore-layout">
      <section className="map-frame surface" aria-label="Atlas">
        <div className="frame-head"><div className="frame-title"><span className="stamp-icon"><MapPin size={16}/></span><div><h2>{state.pilot.name}</h2><span>{count} {count === 1 ? 'cell' : 'cells'} revealed{real ? ' in this area' : ''}</span></div></div><span className="map-mode"><span/> {real ? 'Real-world map' : demo ? 'Fixture district' : 'Field district'}</span></div>
        <AtlasMap key={real ? `real-${live?.view.join(',') ?? 'unlocated'}` : state.pilot.id}
          bounds={real ? (live?.view ?? emptyView) : state.pilot.bbox} cells={state.cells} features={state.features}
          demoPlayer={keyboard ? state.demoPlayer : undefined} realWorld={real}/>
        <div className="map-foot"><span><i/> Confirmed</span><span><i/> Fog</span>
          {hasContours && <span className="contour-key"><i/> Elevation contours</span>}
          <span className={real ? 'map-credits' : undefined}>{real ? mapCredits.map(({ label, url }) => (
            <a key={url} href={url} target="_blank" rel="noopener noreferrer">{label}</a>
          )) : demo ? 'Original synthetic geography' : 'Field Atlas pilot geography'}</span>
        </div>
        {real && <div className="live-map-note" role="status">
          {!live ? 'Start a real walk to load map details near you.' :
            live.map.status === 'loading' ? 'Loading nearby map and terrain…' :
            live.map.status === 'not_loaded' ? 'Map details can be downloaded for this area.' :
            live.map.status === 'unavailable' ? 'Map details are temporarily unavailable. Confirmed cells can still unlock.' :
            mapDate ? `Map data from ${mapDate}` : 'Nearby map details ready.'}
          {live && ['not_loaded', 'unavailable'].includes(live.map.status) && !offline &&
          <button type="button" className="button text small" onClick={atlas.retryRegion}>{live.map.status === 'unavailable' ? 'Retry map details' : 'Load map details'}</button>}
        </div>}
      </section>
      <div className="explore-aside">
        <section className="surface walk-card">
          <div className="frame-title"><span className="stamp-icon"><Footprints size={20}/></span><div><h2>Your walk</h2><span>Exploration</span></div></div>
          <div className={'status-strip' + (offline ? ' is-offline' : '')} role="status">
            {offline ? <CloudOff size={16}/> : <i/>}<span>{offline ? `Offline · ${state.queue.length} pending` : state.busy && !['Finding your location', 'Location ready', 'Waiting for a precise fix'].includes(state.status) ? 'Syncing with your atlas' : state.status}</span>
          </div>
          {real && walk && state.accuracy !== undefined && Number.isFinite(state.accuracy) && <p className="accuracy-label">
            Location accuracy ±{Math.max(1, Math.round(state.accuracy))} m{state.accuracy > 25 ? ' · Discovery needs 25 m or better' : ''}
          </p>}
          {keyboard && <div className="keyboard-help">
            <span className="keycaps" aria-hidden="true"><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd></span>
            <span>Hold W, A, S or D to move.</span>
          </div>}
          <div className="walk-actions">
            {!walk && <button className="button primary full" disabled={state.busy || offline}
              onClick={() => real ? setConsent('real') : demo ? atlas.start('fixture', 'keyboard') : setConsent('district')}>
              {demo ? <Keyboard size={18}/> : <Footprints size={18}/>}
              {real ? 'Start real walk' : demo ? (state.demoPlayer ? 'Resume keyboard walk' : 'Start keyboard walk')
                : state.status === 'Walk paused' ? 'Resume walk' : 'Start walk'}<ArrowRight size={17} className="trailing"/>
            </button>}
            {!walk && demo && <button className="button outline full" disabled={state.busy || offline}
              onClick={() => atlas.start('fixture')}><Footprints size={17}/> Replay demo walk</button>}
            {!walk && demo && state.trace?.gathering && <button className="button outline full" disabled={state.busy || offline} onClick={() => atlas.start('fixture', 'gathering')}><TreePine size={17}/> Replay a gathering walk</button>}
            {active && walk.source === 'fixture' && walk.route !== 'keyboard' && walk.fixtureStep < 2 && <button className="button primary full" disabled={state.busy} onClick={atlas.replay}>
              <Footprints size={17}/>{walk.fixtureStep === 0 ? 'Replay first steps' : 'Replay remaining steps'}<ArrowRight size={17} className="trailing"/>
            </button>}
            {active && <div className="two-actions">
              <button className="button outline" disabled={state.busy} onClick={() => atlas.stop('paused')}><Pause size={15}/> Pause</button>
              <button className="button outline" disabled={state.busy} onClick={() => atlas.stop()}><Square size={13}/> End walk</button>
            </div>}
            {offline && <button className="button outline full" disabled={state.busy} onClick={atlas.reconnect}><RefreshCcw size={16}/> Reconnect &amp; sync</button>}
            {!offline && active && walk.source === 'fixture' && <button className="button outline full" disabled={state.busy} onClick={atlas.simulateOffline}><CloudOff size={17}/> Simulate offline</button>}
            {!offline && isDemo && state.retry.length > 0 && <button className="button text" disabled={state.busy} onClick={atlas.retry}><RefreshCcw size={15}/> Retry last upload</button>}
            {!walk && !real && liveAvailable && <button className="button text" onClick={() => setConsent('real')} disabled={state.busy || offline}><LocateFixed size={16}/> Start real walk</button>}
          </div>
          {state.notice && <p className="status-note" role="status">{state.notice}</p>}
          {walk && <p className="quiet-label"><ShieldCheck size={14}/> Location stays private to your atlas.</p>}
        </section>
        <section className="field-note">
          <div className="field-note-top"><div className="eyebrow">Field journal</div><ArrowDownRight size={19}/></div>
          <strong>{progress?.xp ?? 0}<small> XP</small></strong>
          <p>{progress?.titles.find((item) => item.id === progress.equippedTitle)?.name ?? 'Your next discovery starts here.'}</p>
          <a className="link-button" href="#journal">Open journal <ArrowRight size={15}/></a>
        </section>
      </div>
    </div>}
    <div className="explore-privacy"><Hexagon size={15}/> Each hex is a small area of the district. Only confirmed places appear on your map.</div>

    {consent && <div className="dialog-backdrop" onClick={() => setConsent(undefined)}><section role="dialog" aria-modal="true" aria-labelledby="location-title" className="dialog surface" onClick={(event) => event.stopPropagation()}>
      <span className="stamp-icon"><LocateFixed size={22}/></span><h2 id="location-title">{consent === 'real' ? 'Start a real walk' : 'Record a walk'}</h2>
      <p>Allow browser location and keep this tab visible while you walk. New cells need a location accuracy of 25 m or better. You can pause or end at any time.</p>
      {consent === 'real' && <p>{isPhonePreview
        ? 'This preview sends walk fixes to the host through Cloudflare. It loads map and elevation data using a broad area.'
        : 'Starting this walk loads OpenStreetMap and elevation data for a broad area. Your precise walk fixes stay with Field Atlas.'}</p>}
      <div className="two-actions"><button className="button outline" autoFocus onClick={() => setConsent(undefined)}>Cancel</button><button className="button primary" onClick={() => { setConsent(undefined); if (consent === 'real') void atlas.startReal(); else void atlas.start('native'); }}>{consent === 'real' ? 'Start and load nearby map' : 'Allow location'}</button></div>
    </section></div>}
  </>;
}
