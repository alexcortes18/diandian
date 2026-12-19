// 14 Practice: drills outside the plan and Talk scenarios. Cards decks live in the Cards tab (#/decks, §11).
import { SCENARIOS } from '../../api/_scenarios';
import { Pill } from '../ui/components';
import { Icon } from '../ui/icons';
import { navigate } from '../ui/router';

const DRILLS = [
  { hash: '#/session/speaking', icon: 'mic', title: 'Speaking', sub: 'Read sentences aloud, tone by tone' },
  { hash: '#/session/cloze', icon: 'cloze', title: 'Fill in the blank', sub: 'Word choice in context' },
  { hash: '#/session/listening', icon: 'sound', title: 'Listening', sub: 'Short everyday clips' },
] as const;

export function PracticeScreen() {
  return (
    <div className="page">
      <header className="page-head"><h1 className="h1">Practice</h1></header>
      <a href="#/decks" className="row press" onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate('#/decks'); }}>
        <span className="ic" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}><Icon name="cards" size={20} /></span>
        <span className="t"><b>Cards</b><small>Levels, topics and your red words</small></span>
        <span className="chev"><Icon name="chevron" size={18} /></span>
      </a>
      <div className="sec-label">One skill</div>
      <div>
        {DRILLS.map((d) => (
          <button key={d.hash} type="button" className="row press" onClick={() => navigate(d.hash)}>
            <span className="ic"><Icon name={d.icon} size={20} /></span>
            <span className="t"><b>{d.title}</b><small>{d.sub}</small></span>
            <span className="chev"><Icon name="chevron" size={18} /></span>
          </button>
        ))}
        <div className="row disabled" aria-disabled="true">
          <span className="ic"><Icon name="pen" size={20} /></span>
          <span className="t"><b>Writing</b><small>Optional · stroke order</small></span>
          <Pill grey>Next update</Pill>
        </div>
      </div>
      <div className="sec-label" style={{ marginTop: 26 }}>Talk scenarios</div>
      <div className="scen-grid">
        {SCENARIOS.slice(0, 4).map((s) => (
          <button key={s.key} type="button" className="sc press" onClick={() => navigate(`#/talk/${s.key}`)}>
            <b>{s.titleZh}</b><small>{s.title}</small>
          </button>
        ))}
      </div>
    </div>
  );
}
