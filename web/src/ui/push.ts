// §13 Web push on this device (admin only): "Notify me about new sign-ups".
// Everything that touches the browser goes through `pushDriver`, so tests and the dev mock can swap it.
// iPhone: push exists only in a Home Screen app (iOS 16.4+), where `PushManager` shows up; in Safari it is missing.
// The permission prompt must come straight from a tap: call `pushDriver.requestPermission()` before any await.
import type { PushSubscriptionData } from '../engine/types';

/** ok · ios-home-screen (iPhone Safari: add to Home Screen first) · ios-update (Home Screen app on iOS < 16.4) · unsupported */
export type PushSupport = 'ok' | 'ios-home-screen' | 'ios-update' | 'unsupported';
export type PushPermission = NotificationPermission | 'unsupported';

export interface PushDriver {
  support(): PushSupport;
  permission(): PushPermission;
  requestPermission(): Promise<PushPermission>;
  /** This device's subscription, or null (none, or no service worker yet). */
  current(): Promise<PushSubscriptionData | null>;
  /** Subscribes with the server's VAPID public key (replacing a subscription made with another key). */
  subscribe(publicKey: string): Promise<PushSubscriptionData>;
  /** Unsubscribes; returns the endpoint it had, or null. */
  unsubscribe(): Promise<string | null>;
}

const SW_WAIT_MS = 10_000;

function timeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** base64url → bytes, for `applicationServerKey`. */
export function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const toData = (s: PushSubscription): PushSubscriptionData => s.toJSON() as PushSubscriptionData;

export function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return !!window.matchMedia?.('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  return timeout(navigator.serviceWorker.ready, SW_WAIT_MS, 'service worker');
}

export const browserPush: PushDriver = {
  support() {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'unsupported';
    if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return 'ok';
    if (isIos()) return isStandalone() ? 'ios-update' : 'ios-home-screen';
    return 'unsupported';
  },
  permission() {
    return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  },
  async requestPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.requestPermission();
  },
  async current() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
    // getRegistration (not `ready`): resolves at once when there is no service worker.
    const reg = await timeout(navigator.serviceWorker.getRegistration(), 3_000, 'service worker').catch(() => undefined);
    const sub = await reg?.pushManager?.getSubscription().catch(() => null);
    return sub ? toData(sub) : null;
  },
  async subscribe(publicKey) {
    const reg = await registration();
    const opts = { userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) };
    try {
      return toData(await reg.pushManager.subscribe(opts));
    } catch (err) {
      // Subscribed before with another key (the server's keys changed): start over.
      const old = await reg.pushManager.getSubscription();
      if (!old) throw err;
      await old.unsubscribe();
      return toData(await reg.pushManager.subscribe(opts));
    }
  },
  async unsubscribe() {
    const reg = await registration();
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return null;
    const endpoint = sub.endpoint;
    await sub.unsubscribe();
    return endpoint;
  },
};

/** The driver the screens use (tests and the dev mock replace its methods). */
export const pushDriver: PushDriver = { ...browserPush };

/** A tap on a notification (public/push-sw.js posts `{ type: 'diandian:open', url }`) opens that route. */
export function listenForNotificationClicks(): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => undefined;
  const on = (e: MessageEvent) => {
    const d = e.data as { type?: unknown; url?: unknown } | null;
    if (d && d.type === 'diandian:open' && typeof d.url === 'string' && d.url.startsWith('#/')) window.location.hash = d.url;
  };
  navigator.serviceWorker.addEventListener('message', on);
  return () => navigator.serviceWorker.removeEventListener('message', on);
}
