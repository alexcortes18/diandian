// §13 "Waiting for approval": a calm note for an account the admin hasn't approved yet (Home and Settings → Account).
// Practice works as usual; it is kept on this device and synced once the account is approved.
import type { Account, Settings } from '../engine/types';
import { useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import './account.css';

export const PENDING_TEXT = 'your practice is saved on this device and uploads once you’re approved.';

/** Signed in to the server with an account that waits for approval. */
export const isPending = (s: Pick<Settings, 'token' | 'account'>): boolean => !!s.token && s.account?.status === 'pending';

/** `inline`: inside a Settings box (no card of its own). */
export function PendingBanner({ inline = false, account }: { inline?: boolean; account?: Account | null }) {
  const s = useSettings();
  const pending = account !== undefined ? !!s.token && account?.status === 'pending' : isPending(s);
  if (!pending) return null;
  return (
    <div className={`pending-note${inline ? ' inline' : ''}`} role="status">
      <span className="pn-ic" aria-hidden="true"><Icon name="hourglass" size={18} /></span>
      <span><b>Waiting for approval</b> — {PENDING_TEXT}</span>
    </div>
  );
}
