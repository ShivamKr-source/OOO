import { useEffect, useState } from 'react';
import { Download, Flag, LockKeyhole, LogOut, MapPinOff, RefreshCcw, Settings2, ShieldCheck, UserRound } from 'lucide-react';
import { isDemo, mutation, type Request } from './api';
import type { AtlasState, BrowserAtlas } from './atlas';
import { formatDate, initials } from './content';

type Report = { id: string; kind: string; targetId: string; createdAt: string; status: string; reason?: string; appeal?: string; canAppeal?: boolean };

export function Settings({ request, atlas, state, signOut, reduced, setReduced }: {
  request: Request; atlas: BrowserAtlas; state: AtlasState; signOut: (deleted?: boolean) => void; reduced: boolean; setReduced: (value: boolean) => void;
}) {
  const player = state.player!;
  const [alias, setAlias] = useState(player.displayName);
  const [listed, setListed] = useState(false);
  const [moderator, setModerator] = useState(false);
  const [reports, setReports] = useState<Report[]>([]);
  const [queue, setQueue] = useState<Report[]>([]);
  const [confirm, setConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const refreshReports = () => request<{ reports: Report[] }>('/social/reports').then(({ reports }) => setReports(reports));
  const refreshQueue = () => request<{ reports: Report[] }>('/social/moderation').then(({ reports }) => { setModerator(true); setQueue(reports); });
  useEffect(() => {
    const abort = new AbortController();
    void request<{ alias: string; listed: boolean }>('/social/profile', { signal: abort.signal }).then((profile) => {
      setAlias(profile.alias); setListed(profile.listed);
    }).catch(() => undefined);
    void request<{ reports: Report[] }>('/social/reports', { signal: abort.signal }).then(({ reports }) => setReports(reports)).catch(() => undefined);
    void request<{ reports: Report[] }>('/social/moderation', { signal: abort.signal }).then(({ reports }) => {
      setQueue(reports); setModerator(true);
    }).catch(() => undefined);
    return () => abort.abort();
  }, [request]);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (error) { setError(error instanceof Error ? error.message : 'That account action failed.'); }
    finally { setBusy(false); }
  };
  return <>
    <div className="page-heading"><div><div className="eyebrow"><Settings2 size={15}/> Your atlas</div><h1>Settings<span>.</span></h1><p>Manage your identity, visibility, and location data.</p></div></div>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status" className="feedback">{notice}</p>}
    {state.notice && <p role="status" className="feedback">{state.notice}</p>}
    <div className="split-grid">
      <section className="surface content-card">
        <div className="section-heading"><UserRound size={21}/><h2>Explorer profile</h2></div>
        <div className="journal-row"><span className="avatar">{initials(player.displayName)}</span><div><strong>{player.displayName}</strong><small>Signed in to your private atlas</small></div></div>
        <form onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            await mutation(request, '/social/visibility', { alias: alias.trim(), listed }, 'PUT');
            setNotice('Your explorer profile is saved.');
          });
        }}><label className="field-label">Public alias<input autoComplete="off" minLength={2} maxLength={40} value={alias} onChange={(event) => setAlias(event.target.value)} required/></label>
          <label className="check-line"><input type="checkbox" checked={listed} onChange={(event) => setListed(event.target.checked)}/> List my alias so other explorers can invite me</label>
          <button className="button primary" disabled={busy}>Save profile</button>
        </form>
      </section>
      <section className="surface content-card">
        <div className="section-heading"><ShieldCheck size={22}/><h2>Location &amp; access</h2></div>
        <p>Your confirmed discoveries are private. Active browser walks record while their tab is visible.</p>
        <div className="stack-actions">
          <button className="button outline" disabled={state.busy || state.offline || state.simulatedOffline} onClick={atlas.reload}><RefreshCcw size={16}/> Reload map from server</button>
          <button className="button outline" disabled={state.busy} onClick={atlas.withdraw}><MapPinOff size={17}/> {isDemo ? 'Withdraw location consent' : 'Stop collecting location'}</button>
        </div>
        <label className="check-line"><input type="checkbox" checked={reduced} onChange={(event) => setReduced(event.target.checked)}/> Reduce motion</label>
      </section>
      <section className="surface content-card">
        <div className="section-heading"><LockKeyhole size={21}/><h2>Account data</h2></div>
        <p>Export your discoveries, progression, crafts, and account information. Deleting your account clears its private atlas and profile.</p>
        <div className="stack-actions">
          <button className="button outline" disabled={busy} onClick={() => run(async () => {
            const data = await request<unknown>('/account/export');
            const source = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
            const link = document.createElement('a'); link.href = source; link.download = 'field-atlas-account.json'; link.click();
            window.setTimeout(() => URL.revokeObjectURL(source), 1000);
            setNotice('Your account export is ready.');
          })}><Download size={17}/> Export account data</button>
          <button className="button outline danger" onClick={() => setDeleting(true)}>Delete account</button>
          <button className="button text" disabled={state.busy || busy} onClick={() => signOut()}><LogOut size={17}/> Sign out</button>
        </div>
      </section>
      <section className="surface content-card">
        <div className="section-heading"><Flag size={21}/><h2>Reports</h2></div>
        {reports.length ? reports.map((report) => <div className="report-card" key={report.id}>
          <strong>{report.kind} report</strong><span className="badge">{report.status}</span>
          <p>{report.reason}</p><small>{formatDate(report.createdAt)}</small>
          {(report.canAppeal ?? ['dismissed', 'removed'].includes(report.status)) && <form className="inline-form" onSubmit={(event) => {
            event.preventDefault(); const form = event.currentTarget;
            void run(async () => {
              await mutation(request, `/social/reports/${report.id}/appeal`, { reason: new FormData(form).get('reason') });
              form.reset(); await refreshReports();
            });
          }}><input name="reason" required minLength={8} maxLength={500} aria-label="Appeal reason" placeholder="Reason for appeal"/><button className="button outline" disabled={busy}>Appeal</button></form>}
        </div>) : <p className="empty-state">Reports and appeal decisions appear here.</p>}
      </section>
    </div>
    {moderator && <section className="surface content-card moderation-card">
      <div className="section-heading"><ShieldCheck size={22}/><h2>Moderation queue</h2></div>
      {queue.length ? queue.map((report) => <div className="report-card" key={report.id}>
        <strong>{report.kind} · {report.status}</strong><p>{report.reason}</p>{report.appeal && <p>{report.appeal}</p>}
        <form className="inline-form" onSubmit={(event) => {
          event.preventDefault(); const data = new FormData(event.currentTarget);
          void run(async () => {
            await mutation(request, `/social/moderation/${report.id}`, { decision: data.get('decision'), note: data.get('note') });
            await refreshQueue(); await refreshReports();
          });
        }}><select name="decision" aria-label="Moderation decision"><option value="dismissed">Dismiss</option><option value="removed">Remove</option></select>
          <input name="note" placeholder="Decision note" aria-label="Decision note" minLength={8} maxLength={500} required/><button className="button primary" disabled={busy}>Save decision</button></form>
      </div>) : <p className="empty-state">No reports require review.</p>}
    </section>}
    {deleting && <div className="dialog-backdrop" onClick={() => setDeleting(false)}><form className="surface dialog" role="dialog" aria-modal="true" aria-labelledby="delete-title" onClick={(event) => event.stopPropagation()} onSubmit={(event) => {
      event.preventDefault();
      if (confirm === 'DELETE') void run(async () => {
        await mutation(request, '/account:delete', { confirm });
        signOut(true);
      });
    }}>
      <h2 id="delete-title">Delete your Field Atlas account?</h2><p>This permanently removes your private discoveries, creations, and identity from this atlas.</p>
      <label className="field-label">Enter DELETE to confirm<input autoFocus autoComplete="off" value={confirm} onChange={(event) => setConfirm(event.target.value)}/></label>
      {error && <p className="error">{error}</p>}
      <div className="two-actions"><button type="button" className="button outline" onClick={() => setDeleting(false)}>Cancel</button><button className="button primary danger-fill" disabled={confirm !== 'DELETE' || busy}>Delete account</button></div>
    </form></div>}
  </>;
}
