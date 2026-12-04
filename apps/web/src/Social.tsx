import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, Bell, BellOff, Flag, Handshake, Hexagon, Inbox as InboxIcon, LockKeyhole, MapPin, MessageCircle, Plus, Send, Shield, Sprout, Swords, Users, X } from 'lucide-react';
import { ApiError, isDemo, mutation, type Request } from './api';
import { formatDate, initials, type CraftSummary } from './content';

type Peer = { id: string; alias: string };
type Plot = { id: string; cellId: string; claimed: boolean; ownerId?: string; ownerAlias?: string; canChallenge: boolean };
type Parcel = { id: string; name: string; description: string; eligibleUntil?: string; canClaim: boolean; subplots: Plot[] };
type TerritoryData = { parcels: Parcel[]; xp: number; cooldownUntil?: string; claimXp: number; claimCap: number };
type Thread = { id: string; otherPlayerId: string; otherAlias: string; muted: boolean };
type ChatRequest = { id: string; requesterId: string; requesterAlias: string; recipientAlias: string; recipientId: string; status: string };
type Invite = { id: string; allianceName: string; inviterAlias: string; recipientId: string; status: string };
type Contest = { id: string; challengerId: string; challengerAlias: string; defenderId: string; defenderAlias: string; parcelName: string; subplotId: string; reason?: string; deadline: string; status: string; myVersionId?: string; settlement?: { winnerId?: string; transferred?: boolean; outcome?: string; challenger?: { total: number }; defender?: { total: number }; challengerScore?: { total: number }; defenderScore?: { total: number } } };
type InboxData = { requests: ChatRequest[]; threads: Thread[]; challenges: Contest[]; allianceInvites: Invite[]; blocks: { playerId: string; alias?: string }[] };
type Alliance = { id: string; name: string; ownerId: string; members: { playerId: string; alias: string; role: string }[]; pool: { grantId: string; versionId: string; title: string; ownerId: string; expiresAt?: string }[] };
type ChatMessage = { id: string; authorId: string; text: string; createdAt: string };
type ReportTarget = { kind: 'place' | 'player' | 'message' | 'craft'; id: string };

function useSocialAction(request: Request, refresh: () => Promise<void>) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keys = useRef(new Map<string, string>());
  const perform = async (path: string, body: unknown = {}, method = 'POST') => {
    if (busy) return false;
    const fingerprint = `${method} ${path} ${JSON.stringify(body)}`;
    const key = keys.current.get(fingerprint) ?? crypto.randomUUID();
    keys.current.set(fingerprint, key);
    setBusy(true);
    setError('');
    try {
      await mutation(request, path, body, method, key);
      keys.current.delete(fingerprint);
      await refresh();
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) keys.current.delete(fingerprint);
      setError(error instanceof Error ? error.message : 'The request could not be completed.');
      return false;
    } finally { setBusy(false); }
  };
  return { perform, busy, error, setError };
}

function ReportDialog({ target, close, action }: { target: ReportTarget; close: () => void; action: ReturnType<typeof useSocialAction> }) {
  const [reason, setReason] = useState('');
  return <div className="dialog-backdrop" onClick={close}><form role="dialog" aria-modal="true" aria-labelledby="report-title" className="dialog surface" onClick={(event) => event.stopPropagation()} onSubmit={async (event) => {
    event.preventDefault();
    if (await action.perform('/social/reports', { kind: target.kind, targetId: target.id, reason: reason.trim() })) close();
  }}><div className="section-heading"><Flag size={20}/><h2 id="report-title">Report {target.kind}</h2></div>
    <label className="field-label">Reason<textarea required minLength={8} maxLength={500} rows={4} autoFocus value={reason} onChange={(event) => setReason(event.target.value)}/></label>
    {action.error && <p className="error" role="alert">{action.error}</p>}
    <div className="two-actions"><button type="button" className="button outline" onClick={close}>Cancel</button><button className="button primary" disabled={action.busy || !reason.trim()}>Submit report</button></div>
  </form></div>;
}

export function Territory({ request, playerId, onProgress }: { request: Request; playerId: string; onProgress: () => void }) {
  const [tab, setTab] = useState<'parcels' | 'alliances' | 'gallery'>('parcels');
  const [land, setLand] = useState<TerritoryData>();
  const [alliances, setAlliances] = useState<Alliance[]>([]);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [crafts, setCrafts] = useState<CraftSummary[]>([]);
  const [gallery, setGallery] = useState<CraftSummary[]>([]);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [report, setReport] = useState<ReportTarget>();
  const [challenge, setChallenge] = useState<{ id: string; alias: string }>();
  const [message, setMessage] = useState('');
  const refresh = useCallback(async () => {
    const [land, alliances, peers, crafts, gallery] = await Promise.all([
      request<TerritoryData>('/parcels'), request<{ alliances: Alliance[] }>('/alliances'), request<{ players: Peer[] }>('/social/players'),
      request<{ crafts: CraftSummary[] }>('/crafts'), request<{ crafts: CraftSummary[] }>('/crafts/shared'),
    ]);
    setLand(land); setAlliances(alliances.alliances); setPeers(peers.players); setCrafts(crafts.crafts); setGallery(gallery.crafts);
  }, [request]);
  const action = useSocialAction(request, refresh);
  const { setError } = action;
  useEffect(() => { void refresh().catch((error: Error) => setError(error.message)); }, [refresh, setError]);

  return <>
    <div className="page-heading"><div><div className="eyebrow"><Flag size={15}/> Community atlas</div><h1>Territory<span>.</span></h1>
      <p>Visit marked ground, claim a patch, and build with other explorers.</p></div></div>
    <div className="tab-bar" aria-label="Territory sections">
      <button className={tab === 'parcels' ? 'selected' : ''} onClick={() => setTab('parcels')}><Flag size={16}/> Parcels</button>
      <button className={tab === 'alliances' ? 'selected' : ''} onClick={() => setTab('alliances')}><Handshake size={17}/> Alliances</button>
      <button className={tab === 'gallery' ? 'selected' : ''} onClick={() => setTab('gallery')}><Hexagon size={16}/> Shared gallery</button>
    </div>
    {action.error && !report && <div className="error" role="alert">{action.error}</div>}
    {message && <div className="feedback" role="status">{message}</div>}
    {tab === 'parcels' && <>
      <div className="territory-intro surface">
        <div className="stamp-icon"><MapPin size={22}/></div><div><h2>Claim eligibility</h2><p>{land?.xp ?? 0} / {land?.claimXp ?? 500} XP · A qualifying visit within 24 hours</p>
          {land?.cooldownUntil && <small>Next claim available {formatDate(land.cooldownUntil)}</small>}</div>
        {isDemo && <button className="button outline" disabled={action.busy} onClick={async () => {
          if (await action.perform('/social/demo')) { setMessage('Sandbox XP, materials, and recent visits are ready.'); onProgress(); }
        }}><Sprout size={18}/> Prepare sandbox</button>}
      </div>
      <div className="parcel-grid">
        {land?.parcels.map((parcel) => <section className="surface content-card" key={parcel.id}>
          <div className="parcel-top"><span className="stamp-icon"><Flag size={19}/></span><button className="icon-button" title="Report place" aria-label={`Report ${parcel.name}`} onClick={() => setReport({ kind: 'place', id: parcel.id })}><Flag size={15}/></button></div>
          <h2>{parcel.name}</h2><p>{parcel.description}</p>
          {parcel.eligibleUntil && <span className="badge">Visit valid until {formatDate(parcel.eligibleUntil)}</span>}
          <div className="subplot-list">
            {parcel.subplots.map((plot, index) => <div className="subplot" key={plot.id}><Hexagon size={17}/><div><strong>Plot {index + 1}</strong><small>{plot.ownerId === playerId ? 'Yours' : plot.ownerAlias ?? (plot.claimed ? 'Claimed' : 'Available')}</small></div>
              {!plot.claimed && parcel.canClaim && <input type="checkbox" aria-label={`Select plot ${index + 1} in ${parcel.name}`} checked={selected[parcel.id]?.includes(plot.id) ?? false} onChange={(event) => {
                const current = selected[parcel.id] ?? [];
                const next = event.target.checked ? [...current, plot.id] : current.filter((id) => id !== plot.id);
                if (next.length <= (land.claimCap || 3)) setSelected({ ...selected, [parcel.id]: next });
              }}/>}
              {plot.canChallenge && <button className="button small outline" onClick={() => setChallenge({ id: plot.id, alias: plot.ownerAlias ?? 'Explorer' })}><Swords size={14}/> Contest</button>}
              {plot.ownerId && plot.ownerId !== playerId && <button className="icon-button" title="Request chat" aria-label={`Request chat with ${plot.ownerAlias}`} disabled={action.busy} onClick={async () => {
                if (await action.perform('/chat/requests', { playerId: plot.ownerId, parcelId: parcel.id })) setMessage('Chat request sent.');
              }}><MessageCircle size={17}/></button>}
            </div>)}
          </div>
          {parcel.canClaim && <button className="button primary full" disabled={action.busy || !selected[parcel.id]?.length} onClick={async () => {
            if (await action.perform(`/parcels/${parcel.id}/claim`, { subplotIds: selected[parcel.id] })) { setSelected({ ...selected, [parcel.id]: [] }); setMessage(`Claim confirmed in ${parcel.name}.`); }
          }}>Claim selected <ArrowRight size={16} className="trailing"/></button>}
        </section>)}
      </div>
      {land?.parcels.length === 0 && <section className="surface empty-panel"><Flag size={30}/><h2>Discover a parcel first</h2><p>Make a qualifying visit to see which plots you can claim.</p><a className="button primary" href="#explore">Go exploring <ArrowRight size={16}/></a></section>}
    </>}
    {tab === 'alliances' && <>
      <section className="surface content-card"><div className="section-heading"><Handshake size={22}/><h2>Start an alliance</h2></div>
        <form className="inline-form" onSubmit={async (event) => {
          event.preventDefault(); const form = event.currentTarget; const name = new FormData(form).get('name');
          if (await action.perform('/alliances', { name })) form.reset();
        }}><input name="name" placeholder="Alliance name" required maxLength={50} aria-label="Alliance name"/><button className="button primary" disabled={action.busy}><Plus size={17}/> Create</button></form>
      </section>
      <div className="parcel-grid">
        {alliances.map((alliance) => <section className="surface content-card" key={alliance.id}>
          <div className="section-heading"><Users size={20}/><h2>{alliance.name}</h2></div>
          <h3>Members</h3>
          {alliance.members.map((member) => <div className="journal-row" key={member.playerId}><span className="avatar small">{initials(member.alias)}</span><div><strong>{member.alias}</strong><small>{member.role}</small></div>
            {alliance.ownerId === playerId && member.playerId !== playerId && <button className="button small outline" disabled={action.busy} onClick={() => action.perform(`/alliances/${alliance.id}/members/${member.playerId}/remove`)}>Remove</button>}</div>)}
          {alliance.ownerId === playerId && <form className="inline-form" onSubmit={async (event) => {
            event.preventDefault(); const form = event.currentTarget; const target = new FormData(form).get('player');
            if (await action.perform(`/alliances/${alliance.id}/invite`, { playerId: target })) form.reset();
          }}><select name="player" aria-label="Invite an explorer" defaultValue="" required><option value="" disabled>Choose explorer</option>{peers.filter((peer) => !alliance.members.some((member) => member.playerId === peer.id)).map((peer) => <option value={peer.id} key={peer.id}>{peer.alias}</option>)}</select><button className="button outline" disabled={action.busy}>Invite</button></form>}
          <h3>Craft pool</h3><p>Members can use offered versions in eligible contests.</p>
          {alliance.pool.map((offer) => <div className="journal-row" key={offer.grantId}><div><strong>{offer.title}</strong><small>{offer.expiresAt ? `Until ${formatDate(offer.expiresAt)}` : 'Available to members'}</small></div>
            {offer.ownerId === playerId && <button className="button small outline" disabled={action.busy} onClick={() => action.perform(`/alliances/${alliance.id}/pool/${offer.grantId}/revoke`)}>Revoke</button>}</div>)}
          {crafts.length > 0 && <form className="inline-form" onSubmit={async (event) => {
            event.preventDefault(); const form = event.currentTarget; const data = new FormData(form); const expiry = data.get('expiresAt');
            if (await action.perform(`/alliances/${alliance.id}/pool`, { versionId: data.get('version'), ...(expiry ? { expiresAt: new Date(String(expiry)).toISOString() } : {}) })) form.reset();
          }}><select required aria-label="Craft version to offer" name="version" defaultValue=""><option value="" disabled>Choose craft</option>{crafts.map((craft) => <option value={craft.version.id} key={craft.id}>{craft.title}</option>)}</select><input type="date" name="expiresAt" aria-label="Optional loan expiration date"/><button className="button primary" disabled={action.busy}>Offer</button></form>}
          <button className="button text" disabled={action.busy} onClick={() => action.perform(`/alliances/${alliance.id}/leave`)}>Leave alliance</button>
        </section>)}
      </div>
    </>}
    {tab === 'gallery' && <div className="parcel-grid">{gallery.map((craft) => <section key={craft.id} className="surface content-card community-craft"><div className={`craft-art ${craft.material}`}><Hexagon size={48}/></div><h2>{craft.title}</h2><p>{craft.ownerName} · {craft.material}</p><button className="button text" onClick={() => setReport({ id: craft.id, kind: 'craft' })}><Flag size={15}/> Report craft</button></section>)}
      {gallery.length === 0 && <div className="surface empty-panel"><Hexagon size={30}/><h2>Shared keepsakes</h2><p>Crafts appear here when their creators choose to share them.</p><a className="button primary" href="#workshop">Open Workshop <ArrowRight size={16}/></a></div>}</div>}
    {report && <ReportDialog target={report} action={action} close={() => setReport(undefined)}/>}
    {challenge && <div className="dialog-backdrop" onClick={() => setChallenge(undefined)}><section className="surface dialog" role="dialog" aria-modal="true" aria-labelledby="propose-title" onClick={(event) => event.stopPropagation()}>
      <div className="section-heading"><Swords size={23}/><h2 id="propose-title">Propose a craft contest</h2></div>
      <p>Invite {challenge.alias} to a bridge silhouette contest for this plot. Both players must accept and submit a craft before scoring. A challenger win transfers the selected plot. A tie keeps ownership.</p>
      <div className="two-actions"><button className="button outline" onClick={() => setChallenge(undefined)}>Cancel</button><button className="button primary" disabled={action.busy} onClick={async () => {
        if (await action.perform('/challenges', { subplotId: challenge.id })) { setChallenge(undefined); setMessage('Contest proposal sent. Follow it in your inbox.'); }
      }}>Send proposal</button></div>
    </section></div>}
  </>;
}

export function Inbox({ request, playerId }: { request: Request; playerId: string }) {
  const [data, setData] = useState<InboxData>();
  const [peers, setPeers] = useState<Peer[]>([]);
  const [crafts, setCrafts] = useState<CraftSummary[]>([]);
  const [alliances, setAlliances] = useState<Alliance[]>([]);
  const [tab, setTab] = useState<'chat' | 'contests' | 'invitations'>('chat');
  const [active, setActive] = useState<string>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>();
  const [report, setReport] = useState<ReportTarget>();
  const [notice, setNotice] = useState('');
  const thread = data?.threads.find((item) => item.id === active);
  const refresh = useCallback(async () => {
    const [inbox, peers, crafts, alliances] = await Promise.all([
      request<InboxData>('/inbox'), request<{ players: Peer[] }>('/social/players'), request<{ crafts: CraftSummary[] }>('/crafts'), request<{ alliances: Alliance[] }>('/alliances'),
    ]);
    setData(inbox); setPeers(peers.players); setCrafts(crafts.crafts); setAlliances(alliances.alliances);
    if (active && inbox.threads.some((item) => item.id === active)) {
      const result = await request<{ messages: ChatMessage[]; nextCursor?: string | null }>(`/chat/threads/${active}/messages`);
      setMessages(result.messages); setCursor(result.nextCursor);
    } else { setMessages([]); setCursor(null); }
  }, [request, active]);
  const action = useSocialAction(request, refresh);
  const { setError } = action;
  useEffect(() => {
    void refresh().catch((error: Error) => setError(error.message));
    const timer = window.setInterval(() => { if (!document.hidden && navigator.onLine) void refresh().catch(() => undefined); }, 10000);
    return () => window.clearInterval(timer);
  }, [refresh, setError]);

  const requestChat = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (await action.perform('/chat/requests', { playerId: new FormData(form).get('peer') })) {
      setNotice('Chat request sent. A conversation opens after they accept.');
      form.reset();
    }
  };
  return <>
    <div className="page-heading"><div><div className="eyebrow"><InboxIcon size={15}/> Explorer correspondence</div><h1>Inbox<span>.</span></h1>
      <p>Talk, answer invitations, and follow your craft contests.</p></div></div>
    <div className="tab-bar" aria-label="Inbox sections">
      <button className={tab === 'chat' ? 'selected' : ''} onClick={() => setTab('chat')}><MessageCircle size={16}/> Messages</button>
      <button className={tab === 'contests' ? 'selected' : ''} onClick={() => setTab('contests')}><Swords size={16}/> Contests</button>
      <button className={tab === 'invitations' ? 'selected' : ''} onClick={() => setTab('invitations')}><Handshake size={17}/> Invitations</button>
    </div>
    {action.error && !report && <div className="error" role="alert">{action.error}</div>}
    {notice && <div className="feedback" role="status">{notice}</div>}
    {tab === 'chat' && <div className="inbox-layout">
      <section className="surface content-card"><div className="section-heading"><MessageCircle size={20}/><h2>Conversations</h2></div>
        <form className="inline-form" onSubmit={requestChat}><select aria-label="Explorer to contact" name="peer" defaultValue="" required>
          <option value="" disabled>Choose explorer</option>{peers.map((peer) => <option key={peer.id} value={peer.id}>{peer.alias}</option>)}</select><button className="button outline small" disabled={action.busy}>Request chat</button></form>
        {data?.requests.filter((item) => item.status === 'pending').map((item) => {
          const incoming = item.recipientId === playerId;
          return <div className="journal-row" key={item.id}><div><strong>{incoming ? item.requesterAlias : item.recipientAlias}</strong><small>{incoming ? 'Incoming request' : 'Awaiting response'}</small></div>
            {incoming && <div className="compact-actions"><button className="button primary small" disabled={action.busy} onClick={() => action.perform(`/chat/requests/${item.id}/respond`, { accept: true })}>Accept</button><button className="button outline small" disabled={action.busy} onClick={() => action.perform(`/chat/requests/${item.id}/respond`, { accept: false })}>Decline</button></div>}</div>;
        })}
        <div className="thread-list">{data?.threads.map((item) => <button key={item.id} className={active === item.id ? 'selected' : ''} onClick={() => setActive(item.id)}><span className="avatar small">{initials(item.otherAlias)}</span><span>{item.otherAlias}</span>{item.muted && <BellOff size={14}/>}</button>)}</div>
        {(data?.blocks?.length ?? 0) > 0 && <details className="blocked-list"><summary>Blocked explorers</summary>{data?.blocks.map((entry) => <div key={entry.playerId} className="journal-row"><span>{entry.alias ?? 'Explorer'}</span><button className="button outline small" onClick={() => action.perform('/social/blocks', { playerId: entry.playerId, blocked: false })}>Unblock</button></div>)}</details>}
      </section>
      <section className="surface content-card thread-panel">
        {!thread ? <div className="empty-panel"><LockKeyhole size={30}/><h2>Private conversations</h2><p>Select an accepted conversation to read or send messages.</p></div> : <>
          <div className="thread-heading"><span className="avatar">{initials(thread.otherAlias)}</span><h2>{thread.otherAlias}</h2><div className="compact-actions">
            <button className="icon-button" title={thread.muted ? 'Unmute' : 'Mute'} aria-label={thread.muted ? 'Unmute conversation' : 'Mute conversation'} disabled={action.busy} onClick={() => action.perform(`/chat/threads/${thread.id}/mute`, { muted: !thread.muted })}>{thread.muted ? <BellOff size={17}/> : <Bell size={17}/>}</button>
            <button className="icon-button" title="Report explorer" aria-label="Report explorer" onClick={() => setReport({ kind: 'player', id: thread.otherPlayerId })}><Flag size={16}/></button>
            <button className="icon-button" title="Block explorer" aria-label="Block explorer" disabled={action.busy} onClick={async () => {
              if (window.confirm(`Block ${thread.otherAlias}? They will no longer be able to contact you.`) && await action.perform('/social/blocks', { playerId: thread.otherPlayerId })) setActive(undefined);
            }}><Shield size={17}/></button>
          </div></div>
          <div className="messages" aria-live="polite">{cursor && <button className="button text" onClick={async () => {
            try {
              const page = await request<{ messages: ChatMessage[]; nextCursor?: string }>(`/chat/threads/${thread.id}/messages?before=${encodeURIComponent(cursor)}`);
              setMessages((current) => [...current, ...page.messages]); setCursor(page.nextCursor);
            } catch (error) { setError((error as Error).message); }
          }}>Load earlier messages</button>}
            {[...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((message) => <article className={'message' + (playerId === message.authorId ? ' own' : '')} key={message.id}><p>{message.text}</p><div><small>{formatDate(message.createdAt)}</small>{message.authorId !== playerId && <button className="icon-button" title="Report message" aria-label="Report message" onClick={() => setReport({ kind: 'message', id: message.id })}><Flag size={12}/></button>}</div></article>)}
            {messages.length === 0 && <p className="empty-state">Start the conversation when you’re ready.</p>}
          </div>
          <form className="inline-form" onSubmit={async (event) => {
            event.preventDefault(); const form = event.currentTarget; const text = String(new FormData(form).get('text')).trim();
            if (text && await action.perform(`/chat/threads/${thread.id}/messages`, { text })) form.reset();
          }}><input name="text" placeholder="Write a message…" aria-label="Message text" maxLength={1000} required/><button className="button primary" aria-label="Send message" disabled={action.busy}><Send size={17}/></button></form>
        </>}
      </section>
    </div>}
    {tab === 'contests' && <div className="parcel-grid">{data?.challenges.map((contest) => <section className="surface content-card" key={contest.id}>
      <div className="parcel-top"><span className="stamp-icon"><Swords size={18}/></span><span className="badge">{contest.status}</span></div>
      <h2>{contest.parcelName} contest</h2><p>{contest.challengerAlias} and {contest.defenderAlias} · Bridge silhouette</p>
      <small>Deadline {formatDate(contest.deadline)} · Plot {contest.subplotId}</small>
      {contest.reason && <p>{contest.reason.replaceAll('_', ' ')}</p>}
      {contest.settlement && <div className="feedback"><b>{contest.settlement.winnerId ? (contest.settlement.winnerId === contest.challengerId ? 'Challenger won' : 'Defender won') : 'Tie · ownership retained'}</b><p>Challenger {contest.settlement.challenger?.total ?? contest.settlement.challengerScore?.total ?? '—'} · Defender {contest.settlement.defender?.total ?? contest.settlement.defenderScore?.total ?? '—'}</p></div>}
      {contest.status === 'proposed' && contest.defenderId === playerId && <div className="two-actions">
        <button className="button primary" disabled={action.busy} onClick={() => action.perform(`/challenges/${contest.id}/respond`, { accept: true })}>Accept</button><button className="button outline" disabled={action.busy} onClick={() => action.perform(`/challenges/${contest.id}/respond`, { accept: false })}>Decline</button>
      </div>}
      {contest.status === 'accepted' && <>
        <p>60 points for silhouette, 25 for dimensions, 15 for material budget.</p>
        {contest.myVersionId && <span className="badge">Your submission is saved</span>}
        <form className="inline-form" onSubmit={(event) => { event.preventDefault(); void action.perform(`/challenges/${contest.id}/submit`, { versionId: new FormData(event.currentTarget).get('version') }); }}>
          <select aria-label="Contest craft" name="version" required defaultValue=""><option value="" disabled>Choose a craft</option>{crafts.map((craft) => <option value={craft.version.id} key={craft.id}>{craft.title} · Your craft</option>)}
            {[...new Map(alliances.flatMap((alliance) => alliance.pool).filter((grant) => grant.ownerId !== playerId).map((grant) => [grant.versionId, grant])).values()].map((grant) => <option value={grant.versionId} key={grant.versionId}>{grant.title} · Alliance loan</option>)}
          </select><button className="button primary" disabled={action.busy}>Submit</button>
        </form>
      </>}
      {contest.status === 'locked' && <button className="button primary" disabled={action.busy} onClick={() => action.perform(`/challenges/${contest.id}/settle`)}>Get result</button>}
      {['proposed', 'accepted'].includes(contest.status) && <button className="button text" disabled={action.busy} onClick={() => action.perform(`/challenges/${contest.id}/cancel`)}><X size={15}/> Cancel proposal</button>}
    </section>)}{data?.challenges.length === 0 && <div className="surface empty-panel"><Swords size={28}/><h2>No contests yet</h2><p>Visit an eligible parcel and propose a contest for an occupied plot.</p><a className="button primary" href="#territory">View territory <ArrowRight size={16}/></a></div>}</div>}
    {tab === 'invitations' && <div className="parcel-grid">{data?.allianceInvites.map((invite) => <section className="surface content-card" key={invite.id}><div className="section-heading"><Handshake size={20}/><h2>{invite.allianceName}</h2></div><p>From {invite.inviterAlias} · {invite.status}</p>
      {invite.recipientId === playerId && invite.status === 'pending' && <div className="two-actions"><button className="button primary" disabled={action.busy} onClick={() => action.perform(`/alliances/invitations/${invite.id}/respond`, { accept: true })}>Join alliance</button><button className="button outline" disabled={action.busy} onClick={() => action.perform(`/alliances/invitations/${invite.id}/respond`, { accept: false })}>Decline</button></div>}
    </section>)}{data?.allianceInvites.length === 0 && <div className="surface empty-panel"><Handshake size={29}/><h2>No alliance invitations</h2><p>Invitations from other explorers will appear here.</p></div>}</div>}
    {report && <ReportDialog target={report} action={action} close={() => setReport(undefined)}/>}
  </>;
}
