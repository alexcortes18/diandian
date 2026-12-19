// Form fields for the account screens (§12): a labelled field with a hint / error line, and a password input with
// show / hide. Styles in screens/account.css.
import { forwardRef, useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Icon } from './icons';

/** Label above, the input, then one line: the error (red) or the hint (grey). */
export function Field({ id, label, hint, error, aside, children }: {
  id: string; label: string; hint?: ReactNode; error?: string | null; aside?: ReactNode; children: ReactNode;
}) {
  return (
    <div className={`af${error ? ' has-err' : ''}`}>
      <div className="af-top">
        <label htmlFor={id} className="af-label">{label}</label>
        {aside}
      </div>
      {children}
      {(error || hint) && (
        <div id={`${id}-msg`} className={`af-msg${error ? ' bad' : ''}`} role={error ? 'alert' : undefined}>{error || hint}</div>
      )}
    </div>
  );
}

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { bad?: boolean };

export const TextInput = forwardRef<HTMLInputElement, InputProps>(function TextInput({ bad, className = '', id, ...rest }, ref) {
  return (
    <input ref={ref} id={id} type="text" className={`af-in${bad ? ' bad' : ''} ${className}`} aria-invalid={bad || undefined}
      aria-describedby={id ? `${id}-msg` : undefined} {...rest} />
  );
});

/** Password with a Show / Hide toggle (the toggle never submits and keeps focus in the field). */
export const PasswordInput = forwardRef<HTMLInputElement, InputProps>(function PasswordInput({ bad, className = '', id, ...rest }, ref) {
  const [show, setShow] = useState(false);
  return (
    <div className={`af-pw${bad ? ' bad' : ''}`}>
      <input ref={ref} id={id} type={show ? 'text' : 'password'} className={`af-in${bad ? ' bad' : ''} ${className}`}
        autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={bad || undefined}
        aria-describedby={id ? `${id}-msg` : undefined} {...rest} />
      <button type="button" className="af-eye press" aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show}
        onMouseDown={(e) => e.preventDefault()} onClick={() => setShow((v) => !v)} disabled={rest.disabled}>
        <Icon name={show ? 'eyeOff' : 'eye'} size={20} />
      </button>
    </div>
  );
});

/** A centered dialog with a small form (change password, delete account, reset password…).
 *  Esc / outside tap cancels (unless busy). The confirm button submits the form, so Enter works. */
export function FormDialog({ title, body, confirm, cancel = 'Cancel', danger, busy, disabled, error, onSubmit, onCancel, children, id = 'fd' }: {
  title: string; body?: ReactNode; confirm: string; cancel?: string; danger?: boolean; busy?: boolean; disabled?: boolean;
  /** A message under the fields (red). */ error?: string | null;
  onSubmit: () => void; onCancel: () => void; children?: ReactNode; id?: string;
}) {
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const box = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const first = box.current?.querySelector<HTMLElement>('input:not([disabled])');
    (first ?? box.current?.querySelector<HTMLElement>('button[type=submit]'))?.focus();
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) { e.preventDefault(); e.stopPropagation(); cancelRef.current(); }
    };
    window.addEventListener('keydown', on, true);
    return () => window.removeEventListener('keydown', on, true);
  }, []);
  return (
    <div className="overlay center" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}
      onPointerDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      <form ref={box} className="confirm fd" noValidate onSubmit={(e) => { e.preventDefault(); if (!busy && !disabled) onSubmit(); }}>
        <b id={`${id}-title`}>{title}</b>
        {body && <p>{body}</p>}
        {children && <div className="fd-fields">{children}</div>}
        {error && <div className="fd-err" role="alert">{error}</div>}
        <div className="row">
          <button type="button" className="btn soft press" onClick={onCancel} disabled={busy}>{cancel}</button>
          <button type="submit" className={`btn press${danger ? ' danger' : ''}`} disabled={busy || disabled} aria-busy={busy || undefined}>
            {busy && <span className="spin" aria-hidden="true" />}{confirm}
          </button>
        </div>
      </form>
    </div>
  );
}
