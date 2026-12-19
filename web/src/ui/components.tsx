// Shared v2 components: Button, Option, GradeButtons, ProgressBar, Pill, PlanStepRow, TopBar, ModeToggle,
// Switch, Segmented, Toast, Confirm, SkillBands, KeyHints.
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { Grade, PlanStep, ReadingMode, SkillBand } from '../engine/types';
import { useEngine, useSettings } from './engine-context';
import { cefrIndex, cefrOf, rangeText } from '../engine/cefr';
import { humanInterval, levelShort } from './format';
import { Icon } from './icons';
import { goBack } from './router';

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'soft' | 'line'; busy?: boolean; tall?: boolean };

/** 56 px button (52 on Mac). One primary per screen. `busy` shows a spinner and blocks taps. */
export function Button({ variant = 'primary', busy, tall, className = '', children, disabled, ...rest }: BtnProps) {
  const cls = ['btn', 'press', variant !== 'primary' && variant, tall && 'tall', className].filter(Boolean).join(' ');
  return (
    <button type="button" className={cls} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {busy && <span className="spin" aria-hidden="true" />}
      {children}
    </button>
  );
}

export type OptionState = 'idle' | 'sel' | 'ok' | 'bad' | 'dim';

export function Option({ state = 'idle', sub, latin, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  state?: OptionState; sub?: ReactNode; latin?: boolean;
}) {
  const cls = ['opt', 'press', latin && 'latin', state !== 'idle' && state].filter(Boolean).join(' ');
  return (
    <button type="button" className={cls} aria-pressed={state === 'sel' || undefined} {...rest}>
      <span>{children}</span>
      {sub && <span className="opt-sub">{sub}</span>}
      {state === 'ok' && !sub && <span className="opt-sub" style={{ color: 'var(--good)' }}><Icon name="check" size={18} stroke={2.4} /></span>}
    </button>
  );
}

const GRADE_LABEL: Record<Grade, string> = { 1: 'Again', 2: 'Hard', 3: 'Good', 4: 'Easy' };

/** Again / Hard / Good / Easy with the next interval under each. Good is the suggested (indigo) tile. */
export function GradeButtons({ intervals, onGrade, disabled }: {
  intervals: Record<Grade, string>; onGrade: (g: Grade) => void; disabled?: boolean;
}) {
  return (
    <div className="grades" role="group" aria-label="How well did you know it?">
      {([1, 2, 3, 4] as Grade[]).map((g) => (
        <button key={g} type="button" disabled={disabled}
          className={`g press${g === 1 ? ' again' : ''}${g === 3 ? ' good' : ''}`}
          aria-label={`${GRADE_LABEL[g]}, next in ${humanInterval(intervals[g])} (key ${g})`}
          onClick={() => onGrade(g)}>
          <b>{GRADE_LABEL[g]}</b><small>{humanInterval(intervals[g])}</small>
        </button>
      ))}
    </div>
  );
}

export function ProgressBar({ value, label }: { value: number; label?: string }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className="progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

/** One keyboard hint: the key cap(s), then what it does. */
export type KeyHint = readonly [keys: string | readonly string[], does: string];

/** Small key caps under a card (Mac only; hidden on the phone by CSS): "[Space] flip  [←] Forgot …". */
export function KeyHints({ hints }: { hints: readonly KeyHint[] }) {
  return (
    <div className="keys">
      {hints.map(([k, does]) => (
        <span className="kh" key={does}>
          {(typeof k === 'string' ? [k] : k).map((c) => <kbd key={c}>{c}</kbd>)}{does}
        </span>
      ))}
    </div>
  );
}

export function Pill({ children, grey }: { children: ReactNode; grey?: boolean }) {
  return <span className={`pill${grey ? ' grey' : ''}`}>{children}</span>;
}

/** 26 px circle: filled indigo + check = done, indigo ring + dot = now, grey ring = later. */
export function PlanStepRow({ step, sub, onOpen }: { step: PlanStep; sub?: ReactNode; onOpen?: () => void }) {
  const cls = ['step', 'press', step.status, !step.available && 'off'].filter(Boolean).join(' ');
  const body = (
    <>
      <span className="dot" aria-hidden="true">
        {step.status === 'done' && <Icon name="check" size={14} stroke={3} />}
      </span>
      <span className="t"><b>{step.title}</b><small>{sub ?? step.note}</small></span>
      <span className="m">{step.minutes} min</span>
    </>
  );
  const label = `${step.title}, ${step.status === 'done' ? 'done' : step.status === 'now' ? 'up next' : 'later'}${step.available ? '' : ', not available'}`;
  return onOpen
    ? <button type="button" className={cls} onClick={onOpen} aria-label={label}>{body}</button>
    : <div className={cls} aria-label={label}>{body}</div>;
}

const MODE_ORDER: ReadingMode[] = ['auto', 'pinyin', 'hanzi'];
const MODE_LABEL: Record<ReadingMode, string> = { auto: 'Auto', pinyin: '拼', hanzi: '字' };
const MODE_NAME: Record<ReadingMode, string> = { auto: 'Auto (by memory)', pinyin: 'Pinyin on every word', hanzi: 'Characters only' };

/** The Auto | 拼 | 字 toggle: one button that cycles, as in the mockups' top bars. */
export function ModeToggle() {
  const engine = useEngine();
  const { readingMode } = useSettings();
  const next = MODE_ORDER[(MODE_ORDER.indexOf(readingMode) + 1) % 3];
  return (
    <button type="button" className={`mode press${readingMode === 'auto' ? ' auto' : ''}`}
      aria-label={`Reading support: ${MODE_NAME[readingMode]}. Switch to ${MODE_NAME[next]}`}
      title={`Reading: ${MODE_NAME[readingMode]}`}
      onClick={() => void engine.setSettings({ readingMode: next })}>
      {MODE_LABEL[readingMode]}
    </button>
  );
}

/** Back (or close) · centered title · right slot (defaults to the reading toggle). */
export function TopBar({ title, onBack, back = 'back', right, fallback = '#/today', children }: {
  title?: ReactNode; onBack?: () => void; back?: 'back' | 'close' | 'none'; right?: ReactNode; fallback?: string; children?: ReactNode;
}) {
  return (
    <div className="topbar">
      {back === 'none' ? <span className="spacer" /> : (
        <button type="button" className="icon-btn press" aria-label={back === 'close' ? 'Close' : 'Back'}
          onClick={onBack ?? (() => goBack(fallback))}>
          <Icon name={back} size={22} stroke={2} />
        </button>
      )}
      {title !== undefined && <span className="title">{title}</span>}
      {children}
      {right === undefined ? <span className="spacer" /> : right}
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="sw" disabled={disabled}
      onClick={() => onChange(!checked)} />
  );
}

export function Segmented<T extends string | number>({ value, options, onChange, label }: {
  value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.value)} type="button" aria-pressed={o.value === value} className="press" onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

/** A small dark toast that disappears by itself. */
export function useToast(): [ReactNode, (msg: string) => void] {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 2600);
    return () => clearTimeout(t);
  }, [msg]);
  return [msg ? <div className="toast" role="status">{msg}</div> : null, setMsg];
}

/** A small centered confirm dialog. Esc / outside tap cancels, Enter confirms. */
export function Confirm({ title, body, confirm, cancel = 'Cancel', onConfirm, onCancel, danger }: {
  title: string; body?: ReactNode; confirm: string; cancel?: string; onConfirm: () => void; onCancel: () => void; danger?: boolean;
}) {
  const ok = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => {
    ok.current?.focus();
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelRef.current(); }
    };
    window.addEventListener('keydown', on, true);
    return () => window.removeEventListener('keydown', on, true);
  }, []);
  return (
    <div className="overlay center" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"
      onPointerDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="confirm">
        <b id="confirm-title">{title}</b>
        {body && <p>{body}</p>}
        <div className="row">
          <Button variant="soft" onClick={onCancel}>{cancel}</Button>
          <button ref={ok} type="button" className={`btn press${danger ? ' danger' : ''}`} onClick={onConfirm}>{confirm}</button>
        </div>
      </div>
    </div>
  );
}

/** Skill bands (Progress): name, CEFR band (range when uncertain) with the TOCFL level, and a Pre-A1…C2 ladder. */
export function SkillBands({ bands }: { bands: { name: string; band?: SkillBand }[] }) {
  return (
    <div className="skills">
      {bands.map(({ name, band }) => {
        const at = band ? cefrIndex(band.cefr ?? cefrOf(band.level)) : -1;
        return (
          <div className="sk" key={name} aria-label={band ? `${name}: ${rangeText(band)}` : `${name}: not measured`}>
            <div className="l">
              <b>{name}</b>
              {band
                ? <span>{rangeText(band)} <small>· {levelShort(band.level)}{band.flags?.includes('self-rated') ? ' · self-rated' : band.flags?.includes('provisional') ? ' · provisional' : ''}</small></span>
                : <span className="faint">Not measured</span>}
            </div>
            <div className="lad" aria-hidden="true">
              {[0, 1, 2, 3, 4, 5, 6].map((i) => <i key={i} className={i <= at ? 'on' : ''} />)}
            </div>
          </div>
        );
      })}
    </div>
  );
}
