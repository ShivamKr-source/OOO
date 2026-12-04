import { BookOpen, Droplets, Gem, Hexagon, LockKeyhole, MapPin, Medal, Sprout, TreePine } from 'lucide-react';
import { formatDate, type Inventory, type Progress } from './content';
import type { Cell } from './atlas';

const resources = {
  wood: { name: 'Wood', icon: TreePine, source: 'Wooded parks and trails', style: 'wood' },
  water: { name: 'Water', icon: Droplets, source: 'Approved shoreline paths', style: 'water' },
  rock: { name: 'Rock', icon: Gem, source: 'Approved rocky trails', style: 'rock' },
};

export function Journal({ progress, inventory, cells, equip, busy }: { progress?: Progress; inventory?: Inventory; cells: Cell[]; equip: (id: string | null) => void; busy: boolean }) {
  const next = progress?.nextTitle;
  const xp = progress?.xp ?? 0;
  return <>
    <div className="page-heading"><div><div className="eyebrow"><BookOpen size={15}/> Personal record</div><h1>Journal<span>.</span></h1>
      <p>Discoveries, earned titles, and what you brought home.</p></div></div>
    <section className="journal-banner surface">
      <div><div className="eyebrow"><Sprout size={15}/> Explorer progress</div><strong>{xp}<small> XP</small></strong>
        <p>{next ? `${Math.max(0, next.threshold - xp)} XP to ${next.name}` : progress ? 'All pilot titles earned.' : 'Loading your progress…'}</p>
        {next && <progress aria-label={`XP toward ${next.name}`} value={xp} max={next.threshold}/>}
      </div><img src="/atlas-cover.jpg" alt="Painted valley with a pond and village"/>
    </section>
    <div className="split-grid">
      <section className="surface content-card"><div className="section-heading"><Medal size={21}/><h2>Titles</h2></div>
        {progress?.titles.map((title) => <div className="journal-row" key={title.id}><div className="stamp-icon">{title.earned ? <Medal size={18}/> : <LockKeyhole size={16}/>}</div>
          <div><strong>{title.name}</strong><small>{title.threshold} XP · {title.earned ? 'Earned' : 'Locked'}</small></div>
          {title.earned && <button type="button" className={'button small ' + (progress.equippedTitle === title.id ? 'outline' : 'primary')} disabled={busy} onClick={() => equip(progress.equippedTitle === title.id ? null : title.id)}>{progress.equippedTitle === title.id ? 'Unequip' : 'Equip'}</button>}
        </div>)}
      </section>
      <section className="surface content-card"><div className="section-heading"><TreePine size={21}/><h2>Materials</h2></div>
        {Object.entries(resources).map(([id, { name, icon: Icon, source, style }]) => {
          const resource = inventory?.resources?.find((item) => item.id === id);
          return <div key={id} className="journal-row"><div className={`stamp-icon ${style}`}><Icon size={18}/></div><div><strong>{name}</strong><small>{source} · {Math.floor((resource?.carryMs ?? 0) / 1000)}/60 sec toward next</small></div><b className="row-quantity">{resource?.quantity ?? 0}</b></div>;
        })}
      </section>
    </div>
    <div className="split-grid">
      <section className="surface content-card"><div className="section-heading"><Hexagon size={21}/><h2>Discoveries</h2></div>
        {cells.length ? [...cells].sort((a, b) => b.revision - a.revision).slice(0, 12).map((cell) =>
          <div className="journal-row" key={cell.cellId}><div className="stamp-icon"><MapPin size={17}/></div><div><strong>Cell {cell.cellId.slice(-6).toUpperCase()}</strong><small>{formatDate(cell.discoveredAt)}</small></div><span className="badge">Confirmed</span></div>) :
          <p className="empty-state">Your confirmed discoveries will appear here after a walk.</p>}
      </section>
      <section className="surface content-card"><div className="section-heading"><BookOpen size={21}/><h2>Activity</h2></div>
        {progress?.recent.length ? progress.recent.slice(0, 12).map((entry, index) => <div key={`${entry.createdAt}-${index}`} className="journal-row"><div><strong>{entry.reason === 'first_discovery' || entry.reason === 'discovery' ? 'New cell discovered' : entry.reason.replaceAll('_', ' ')}</strong><small>{formatDate(entry.createdAt)}</small></div><b className="row-quantity positive">+{entry.xp} XP</b></div>) : <p className="empty-state">XP from discoveries will appear here.</p>}
      </section>
    </div>
  </>;
}
