// Level page (#/level, CONTRACTS §9): a four-skill CEFR profile (Listening, Reading, Speaking, Writing), each
// retestable on its own (~5 min) or all together (~20 min). Bands come from engine.skillLevels() (latest per
// skill on any device); history from placementHistory(). Not an official score: short adaptive tests are ±1 band.
import { useState } from 'react';
import { bandText, CEFR_BANDS, CEFR_MEANING, cefrIndex, hasFlag, rangeText, SKILL_NAME, tocflText } from '../engine/cefr';
import type { Cefr, PlacementResult, Skill, SkillBand } from '../engine/types';
import { Button, Confirm } from '../ui/components';
import { useEngine, useEngineQuery, useSettings } from '../ui/engine-context';
import { shortDate } from '../ui/format';
import { Icon } from '../ui/icons';
import { navigate, placementHash } from '../ui/router';
import { aiOff, useApiStatus } from '../ui/status';

export const SKILL_ORDER: Skill[] = ['listening', 'reading', 'speaking', 'writing'];
const WHAT: Record<Skill, string> = {
  listening: 'Hear sentences: pick the meaning, pick the exact words, type what you hear.',
  reading: 'Words you know, sentence meaning, fill the gap, finish the words.',
  speaking: 'Repeat what you hear and read aloud (needs the speech key).',
  writing: 'Type characters from pinyin, put words in order, type what you hear.',
};

/** Median of the measured (not self-rated, not invalid) bands, lower middle when even. */
export function overallBand(levels: Partial<Record<Skill, SkillBand>>): Cefr | null {
  const idx = SKILL_ORDER.map((s) => levels[s])
    .filter((b): b is SkillBand => !!b && !hasFlag(b, 'self-rated'))
    .map((b) => cefrIndex(b.cefr ?? 'Pre-A1'))
    .sort((a, b) => a - b);
  if (!idx.length) return null;
  return CEFR_BANDS[idx[Math.floor((idx.length - 1) / 2)]];
}

/** Pre-A1 … C2 ladder: filled up to the band, lighter over the rest of the range. */
export function CefrLadder({ band, labels = true }: { band?: SkillBand; labels?: boolean }) {
  const at = band ? cefrIndex(band.cefr ?? 'Pre-A1') : -1;
  const lo = band?.range ? cefrIndex(band.range[0]) : at;
  const hi = band?.range ? cefrIndex(band.range[1]) : at;
  return (
    <div className="cefr-lad" aria-hidden="true">
      {CEFR_BANDS.map((c, i) => (
        <span key={c} className={i <= at ? 'on' : i >= lo && i <= hi ? 'rng' : ''}>
          <i />
          {labels && <small>{c}</small>}
        </span>
      ))}
    </div>
  );
}

/** Tags under a band: provisional, self-rated, top of what the items can show, invalid. */
export function BandTags({ band, skill }: { band: SkillBand; skill: Skill | 'vocab' }) {
  const tags: string[] = [];
  if (hasFlag(band, 'self-rated')) tags.push('self-rated');
  if (hasFlag(band, 'provisional')) tags.push('provisional');
  if (hasFlag(band, 'capped')) tags.push(skill === 'writing' || skill === 'speaking' ? 'B1+ needs a graded task' : 'top of the word list');
  if (hasFlag(band, 'invalid')) tags.push('retake: too many made-up words');
  if (!tags.length) return null;
  return <span className="tags">{tags.map((t) => <span key={t} className="pill grey">{t}</span>)}</span>;
}

function history(all: PlacementResult[], skill: Skill): { at: string; band: SkillBand }[] {
  return all.filter((r) => r.skills?.[skill]).map((r) => ({ at: r.finished, band: r.skills[skill]! }));
}

/** A tiny line of the band over time (oldest → newest). */
export function Sparkline({ points }: { points: { at: string; band: SkillBand }[] }) {
  if (points.length < 2) return null;
  const w = 84;
  const h = 26;
  const ys = points.map((p) => cefrIndex(p.band.cefr ?? 'Pre-A1'));
  const step = w / Math.max(1, points.length - 1);
  const y = (v: number) => h - 3 - (v / 6) * (h - 6);
  const d = ys.map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  return (
    <svg className="spark" width={w} height={h} viewBox={`-3 0 ${w + 6} ${h}`} role="img"
      aria-label={`History: ${points.map((p) => `${shortDate(p.at)} ${bandText(p.band)}`).join(', ')}`}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      {ys.map((v, i) => <circle key={i} cx={i * step} cy={y(v)} r={i === ys.length - 1 ? 3 : 2} fill="currentColor" />)}
    </svg>
  );
}

function SkillCard({ skill, band, past, speech, noAi, onRetest }: {
  skill: Skill; band?: SkillBand; past: { at: string; band: SkillBand }[]; speech: boolean; noAi?: boolean; onRetest: () => void;
}) {
  const needsKey = skill === 'speaking' && !speech;
  return (
    <section className="lv-card" aria-label={`${SKILL_NAME[skill]}: ${band ? rangeText(band) : 'not tested'}`}>
      <div className="lv-top">
        <b>{SKILL_NAME[skill]}</b>
        {band && <span className="when">{shortDate(band.measured)}</span>}
      </div>
      {band ? (
        <>
          <div className="lv-band">
            <span className="big">{rangeText(band)}</span>
            <span className="tocfl zh">≈ {tocflText(band.level)}</span>
          </div>
          <BandTags band={band} skill={skill} />
        </>
      ) : (
        <div className="lv-band"><span className="big faint">—</span><span className="tocfl">Not tested yet</span></div>
      )}
      <CefrLadder band={band} />
      {needsKey && <p className="lv-note">{noAi ? 'Ask the admin to turn on Talk & Speaking for your account — self-rated for now.' : 'Needs the speech key — self-rated for now.'}</p>}
      <div className="lv-foot">
        {past.length >= 2
          ? <span className="lv-hist"><Sparkline points={past} /><small>{past.length} tests</small></span>
          : <small className="faint">{band ? '1 test' : WHAT[skill]}</small>}
        <button type="button" className="text-btn accent press" onClick={onRetest}>{band ? 'Retest' : 'Test'} · 5 min</button>
      </div>
    </section>
  );
}

export function LevelScreen() {
  const engine = useEngine();
  const settings = useSettings(); // re-render on engine changes
  const api = useApiStatus(settings.token);
  const noAi = aiOff(settings, api);
  const speech = api.speech && !noAi;
  const prog = useEngineQuery((e) => e.progress());
  const [confirm, setConfirm] = useState<Skill[] | null>(null);
  const levels = engine.skillLevels();
  const all = engine.placementHistory();
  const inProgress = engine.placementInProgress();
  const tested = SKILL_ORDER.some((s) => levels[s]);
  const overall = overallBand(levels);
  const learned = prog.data?.levels.reduce((n, l) => n + l.known, 0) ?? 0;
  const words = Math.max(hasFlag(levels.vocab, 'invalid') ? 0 : levels.vocab?.words ?? 0, learned);

  const start = (skills: Skill[]) => {
    if (inProgress) setConfirm(skills);
    else navigate(placementHash(skills.length === 4 ? undefined : skills));
  };
  const go = (skills: Skill[]) => {
    setConfirm(null);
    navigate(placementHash(skills.length === 4 ? undefined : skills, true));
  };

  return (
    <div className="page level">
      <header className="page-head" style={{ marginBottom: 6 }}><h1 className="h1">Level</h1></header>
      {tested ? (
        <p className="lv-overall">
          {overall && <><b>{overall}</b> overall · </>}
          {words > 0 ? <>≈ <b className="num">{words.toLocaleString('en-US')}</b> words known</> : 'Your level per skill'}
        </p>
      ) : (
        <p className="lv-intro">
          Where you stand in each skill on the CEFR scale (Pre-A1 to C2), with the matching TOCFL level. The short tests are
          modelled on TOCFL and HSK, adapt to your answers, and can be redone whenever you like.
        </p>
      )}

      {inProgress && (
        <button type="button" className="lt-card press" onClick={() => navigate('#/placement')}>
          <span className="t"><b>Resume level test</b><small>Pick up where you left off</small></span>
          <span className="go">Resume<Icon name="chevron" size={18} stroke={2} /></span>
        </button>
      )}

      <div className="lv-cta">
        <Button onClick={() => start(SKILL_ORDER)}>Test all skills · about 20 min</Button>
      </div>

      {!tested && <div className="sec-label">Or test one skill · about 5 min each</div>}
      <div className="lv-grid">
        {SKILL_ORDER.map((s) => (
          <SkillCard key={s} skill={s} band={levels[s]} past={history(all, s)} speech={speech} noAi={noAi} onRetest={() => start([s])} />
        ))}
      </div>

      <a href="#/progress" className="row press lv-progress" style={{ marginTop: 14 }}
        onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate('#/progress'); }}>
        <span className="ic"><Icon name="progress" size={20} /></span>
        <span className="t"><b>Your progress</b><small>Words known and the week ahead</small></span>
        <span className="chev"><Icon name="chevron" size={18} /></span>
      </a>

      {levels.vocab && (
        <p className="lv-vocab">
          Vocabulary <b>{bandText(levels.vocab)}</b> · ≈ {(levels.vocab.words ?? 0).toLocaleString('en-US')} list words
          {hasFlag(levels.vocab, 'invalid') && <> · <span className="bad-text">retake: too many made-up words marked known</span></>}
          <span className="faint"> · tested with Reading</span>
        </p>
      )}

      <details className="lv-what">
        <summary>What do A1–C2 mean?</summary>
        <ul>
          {CEFR_BANDS.map((c) => <li key={c}><b>{c}</b><span>{CEFR_MEANING[c]}</span></li>)}
        </ul>
        <p className="faint">
          CEFR Companion Volume (Council of Europe, 2020), shortened. TOCFL: Novice 1–2 ≈ Pre-A1, Level 1 = A1 … Level 5 = C1.
          These are quick estimates (about ±1 band), not official scores. Writing and speaking go up to B1 here; higher needs
          a graded task. Listening above A2 uses the device voice, so it is marked provisional.
        </p>
      </details>

      {confirm && (
        <Confirm title="Replace the paused test?" body="A level test is paused. Starting this one discards it." confirm="Start new" cancel="Keep it"
          onConfirm={() => go(confirm)} onCancel={() => setConfirm(null)} />
      )}
    </div>
  );
}
