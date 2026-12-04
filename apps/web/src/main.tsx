import '@fontsource-variable/dm-sans';
import '@fontsource-variable/fraunces';
import './styles.css';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, BookOpen, Compass, Flag, Hammer, Hexagon, Inbox as InboxIcon, Settings2, ShieldCheck, Sparkles } from 'lucide-react';
import { ApiError, authenticated, clearSession, isDemo, restoreSession, signIn, type Request } from './api';
import { BrowserAtlas } from './atlas';
import { initials, type Inventory, type Progress } from './content';
import { Explore } from './Explore';
import { Journal } from './Journal';
import { Inbox, Territory } from './Social';
import { Settings } from './Settings';

const Workshop = lazy(() => import('./workshop/Workshop'));
const nav = [
  { id: 'explore', label: 'Explore', icon: Compass },
  { id: 'journal', label: 'Journal', icon: BookOpen },
  { id: 'workshop', label: 'Workshop', icon: Hammer },
  { id: 'territory', label: 'Territory', icon: Flag },
  { id: 'inbox', label: 'Inbox', icon: InboxIcon },
] as const;
type Page = typeof nav[number]['id'] | 'settings';
const atlas = new BrowserAtlas();

function locationPage(): Page {
  const candidate = location.hash.slice(1);
  return candidate === 'settings' || nav.some((item) => item.id === candidate) ? candidate as Page : 'explore';
}

function Brand() {
  return <a className="brand" href="#explore" aria-label="Field Atlas home"><img src="/mark.svg" alt=""/><span>Field Atlas</span></a>;
}

function localIdentity(token: string) {
  const encoded = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(encoded), (entry) => entry.charCodeAt(0));
  const { iss, sub } = JSON.parse(new TextDecoder().decode(bytes));
  if (typeof iss !== 'string' || typeof sub !== 'string') throw new Error('The sign-in session needs to be refreshed.');
  return `${iss}|${sub}`;
}

function Welcome({ error, loading }: { error: string; loading: boolean }) {
  const [busy, setBusy] = useState(false);
  const [signInError, setSignInError] = useState('');
  return <main className="welcome">
    <div className="welcome-copy">
      <Brand/>
      <div className="welcome-text">
        <div className="eyebrow"><Compass size={16}/> A game of discovery</div>
        <h1>Every walk<br/>leaves a <em>mark.</em></h1>
        <p>Reveal a private atlas of the places you explore. Gather along the way and turn your discoveries into keepsakes.</p>
        <button type="button" disabled={busy || loading} className="button primary landing-cta" onClick={async () => {
          setBusy(true); setSignInError('');
          try { await signIn(); }
          catch (error) { setSignInError(error instanceof Error ? error.message : 'Sign-in is unavailable.'); setBusy(false); }
        }}><Compass size={19}/>{loading ? 'Opening your atlas…' : busy ? 'Opening sign-in…' : 'Sign in to explore'}<ArrowRight size={18}/></button>
        {(error || signInError) && <p className="error" role="alert">{signInError || error}</p>}
      </div>
      <div className="welcome-note"><ShieldCheck size={17}/> Your discoveries are private.</div>
    </div>
    <figure className="welcome-art"><img src="/atlas-cover.jpg" alt="Illustration of a valley village, a quiet pond, and wooded paths"/><figcaption><span><Compass size={16}/></span> Field Atlas</figcaption></figure>
  </main>;
}

function App() {
  const state = useSyncExternalStore(atlas.subscribe, atlas.get);
  const [token, setToken] = useState<string>();
  const [identity, setIdentity] = useState<string>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [page, setPage] = useState<Page>(locationPage);
  const [progress, setProgress] = useState<Progress>();
  const [inventory, setInventory] = useState<Inventory>();
  const [progressBusy, setProgressBusy] = useState(false);
  const [reduced, setReduced] = useState(() => localStorage.getItem('field-atlas-reduced') === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches);
  const request = useMemo<Request | undefined>(() => token ? authenticated(token) : undefined, [token]);

  useEffect(() => {
    const hash = () => { setPage(locationPage()); window.scrollTo({ top: 0 }); };
    window.addEventListener('hashchange', hash);
    window.addEventListener('online', atlas.sync);
    window.addEventListener('offline', atlas.sync);
    document.addEventListener('visibilitychange', atlas.background);
    const timer = window.setInterval(atlas.sync, 3000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('hashchange', hash);
      window.removeEventListener('online', atlas.sync);
      window.removeEventListener('offline', atlas.sync);
      document.removeEventListener('visibilitychange', atlas.background);
    };
  }, []);

  const signOut = useCallback(async (deleted = false) => {
    if (deleted && state.player) {
      const draft = `field-atlas:workshop:v1:${state.player.playerId}`;
      localStorage.removeItem(draft);
      localStorage.removeItem(`${draft}:finalize`);
    }
    if (identity) await atlas.signOut(identity, deleted).catch(() => atlas.detach());
    clearSession();
    setToken(undefined); setIdentity(undefined); setReady(true); setError('');
    setProgress(undefined); setInventory(undefined); setNotice(deleted ? 'Your Field Atlas account was deleted.' : '');
    history.replaceState(null, '', '/');
    setPage('explore');
  }, [identity, state.player]);

  useEffect(() => {
    void (async () => {
      try {
        const saved = await restoreSession();
        if (!saved) return;
        const identity = localIdentity(saved);
        setToken(saved); setIdentity(identity);
        await atlas.attach(authenticated(saved), identity, () => {
          atlas.detach(); clearSession(); setToken(undefined); setIdentity(undefined);
          setError('Your sign-in expired. Sign in again to open your atlas.');
        });
      } catch (error) {
        atlas.detach(); clearSession(); setToken(undefined);
        setError(error instanceof Error ? error.message : 'Your atlas could not be opened.');
      } finally { setReady(true); }
    })();
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('reduce-motion', reduced);
    localStorage.setItem('field-atlas-reduced', String(reduced));
  }, [reduced]);

  const refreshProgress = useCallback(() => {
    if (!request || state.offline || state.simulatedOffline) return;
    void Promise.all([request<Progress>('/progress'), request<Inventory>('/inventory')]).then(([progress, inventory]) => {
      setProgress(progress); setInventory(inventory);
    }).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) return;
      setNotice(error instanceof Error ? error.message : 'Progress is temporarily unavailable.');
    });
  }, [request, state.offline, state.simulatedOffline]);
  useEffect(() => { if (state.player) refreshProgress(); }, [refreshProgress, state.updated, state.player]);

  const equip = (id: string | null) => {
    if (!request || progressBusy) return;
    setProgressBusy(true); setNotice('');
    void request<Progress>('/profile/equipped-title', { method: 'PUT', body: JSON.stringify({ titleId: id }) }).then(setProgress)
      .catch((error: Error) => setNotice(error.message)).finally(() => setProgressBusy(false));
  };

  if (!state.player || !request || !ready) return <Welcome error={error || notice} loading={!ready}/>;
  const player = state.player;
  const title = progress?.titles.find((item) => item.id === progress.equippedTitle)?.name;
  return <div className="app-layout">
    <a className="jump-link" href="#view-content" onClick={(event) => { event.preventDefault(); document.getElementById('view-content')?.focus(); }}>Skip to content</a>
    <aside className="sidebar">
      <Brand/>
      <nav aria-label="Main navigation">{nav.map(({ id, label, icon: Icon }) =>
        <a key={id} href={`#${id}`} className={page === id ? 'active' : ''} aria-label={label} aria-current={page === id ? 'page' : undefined}><Icon size={20} strokeWidth={1.7}/><span>{label}</span></a>,
      )}</nav>
      <div className="sidebar-foot">
        {isDemo && <div className="sidebar-note"><Hexagon size={14}/> Local fixture</div>}
        <a className={'settings-link' + (page === 'settings' ? ' active' : '')} href="#settings" aria-label="Settings" aria-current={page === 'settings' ? 'page' : undefined}><Settings2 size={18}/> <span>Settings</span></a>
        <a className="profile sidebar-profile" href="#settings" aria-label={`${player.displayName}, account settings`}>
          <span className="avatar">{initials(player.displayName)}</span><span><b>{player.displayName}</b><small>{title ?? 'Explorer'}</small></span>
        </a>
      </div>
    </aside>
    <div className="app-body">
      <header className="topbar"><span className="trail"><Compass size={16}/> Atlas <span>/</span> {page === 'settings' ? 'Settings' : nav.find((item) => item.id === page)?.label}</span>
        <div className="topbar-actions">{(state.offline || state.simulatedOffline) && <span className="badge offline">Offline</span>}<a className="xp-pill" href="#journal"><Sparkles size={15}/> <span>{progress?.xp ?? 0} XP</span></a>
        <a className="profile top-profile" href="#settings" aria-label={`${player.displayName}, settings`}><span className="avatar small">{initials(player.displayName)}</span></a></div>
      </header>
      <main className="app-content" id="view-content" tabIndex={-1}>
        {notice && <p className="feedback" role="status">{notice} <button className="button text small" onClick={() => setNotice('')}>Dismiss</button></p>}
        {page === 'explore' && <Explore atlas={atlas} state={state} progress={progress}/>}
        {page === 'journal' && <Journal progress={progress} inventory={inventory} cells={state.cells} equip={equip} busy={progressBusy}/>}
        {page === 'workshop' && <>
          <div className="page-heading"><div><div className="eyebrow"><Hammer size={15}/> Your craft studio</div><h1>Workshop<span>.</span></h1><p>Shape a keepsake from the materials you found along the way.</p></div></div>
          <Suspense fallback={<div className="surface empty-panel">Opening your workbench…</div>}><Workshop playerId={player.playerId} request={request} onInventoryChanged={refreshProgress} showHeading={false} reducedMotion={reduced}/></Suspense>
        </>}
        {page === 'territory' && <Territory request={request} playerId={player.playerId} onProgress={refreshProgress}/>}
        {page === 'inbox' && <Inbox request={request} playerId={player.playerId}/>}
        {page === 'settings' && <Settings request={request} atlas={atlas} state={state} signOut={signOut} reduced={reduced} setReduced={setReduced}/>}
      </main>
    </div>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App/>);
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => undefined));
}
