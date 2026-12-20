// Dev-only preview with the mock engine (no network, no IndexedDB): `npm run dev` → http://localhost:5173/dev/mock.html
// Not part of the build (vite builds index.html only). Settings persist in localStorage 'diandian.mock.settings'.
// /api/auth, /api/admin and /api/status are faked below (this page only, never in the app) so the sign-in and Users
// screens work. Log in with any username and a password of 8+ characters ("wrongpass" → wrong password; username
// "taken" → taken on sign-up). localStorage 'diandian.mock.api' = 'down' (server unreachable), 'closed' (sign-ups
// closed), 'limit' (too many tries), 'notadmin' (403 on /api/admin), 'empty' (no users), 'error' (500 on /api/admin).
// §13 Several modes can be combined with commas. Sign-ups wait for approval by default ("Sign-ups" in Settings switches
// Open / Needs approval / Closed); usernames starting with "pending" log in as pending accounts. Push in Settings:
// 'nopush' (no VAPID keys on the server), 'ios' (iPhone Safari: Home Screen hint), 'denied' (blocked), 'push-on'
// (this device already subscribed); otherwise the browser "supports" push and the switch works (nothing is sent).
// §14 Own keys (Settings → My keys): Test and Talk / Speaking with a user key are faked here, nothing leaves the page.
// A key containing "bad" (any case), or the region "westus", fails the Test like a rejected key; any other well-formed
// key works. Made-up keys that pass the shape check: Anthropic `sk-ant-api03-` + 20 or more letters, Azure 32 hex digits.
import { createRoot } from 'react-dom/client';
import '../src/styles.css';
import { App } from '../src/app';
import type { Account, AdminRequest, AdminUser, AuthRequest, PushSubscriptionData, SignupMode } from '../src/engine/types';
import { OWN_KEY_HEADERS } from '../api/_keyshape';
import { createMockEngine } from '../src/ui/mock-engine';
import { pushDriver } from '../src/ui/push';

const NOW = Date.now();
const H = 3_600_000, D = 24 * H;
const users: (AdminUser & { password: string })[] = [
  { id: 'u_alex', username: 'alex', admin: true, ai: true, status: 'active', created: NOW - 40 * D, lastSeen: NOW - 4 * 60_000, events: 18_342, password: 'password' },
  { id: 'u_mei', username: 'mei.lin', admin: false, ai: true, status: 'active', created: NOW - 12 * D, lastSeen: NOW - 3 * H, events: 2_410, password: 'password' },
  { id: 'u_sam', username: 'sam_k', admin: false, ai: false, status: 'active', created: NOW - 6 * D, lastSeen: NOW - 2 * D, events: 655, password: 'password' },
  { id: 'u_jo', username: 'jo-ellen', admin: false, ai: false, status: 'active', created: NOW - 2 * D, lastSeen: NOW - 26 * H, events: 48, password: 'password' },
  { id: 'u_new', username: 'newbie24', admin: false, ai: false, status: 'active', created: NOW - 50 * 60_000, lastSeen: null, events: 0, password: 'password' },
  { id: 'u_pat', username: 'pat.wu', admin: false, ai: false, status: 'pending', created: NOW - 25 * 60_000, lastSeen: NOW - 20 * 60_000, events: 0, password: 'password' },
  { id: 'u_lin', username: 'lin_88', admin: false, ai: false, status: 'pending', created: NOW - 5 * H, lastSeen: NOW - 5 * H, events: 0, password: 'password' },
];
users.sort((a, b) => b.created - a.created);

const modes = () => { try { return (localStorage.getItem('diandian.mock.api') ?? '').split(','); } catch { return []; } };
const has = (m: string) => modes().includes(m);
let signupMode: SignupMode = 'approval';
const pushDevices = new Set<string>(has('push-on') ? ['https://web.push.apple.com/this-device'] : []);
/** A fake VAPID public key (65 bytes, not a real key): push is "set up" unless the mode is 'nopush'. */
const FAKE_KEY = btoa(String.fromCharCode(4, ...Array(64).fill(7))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const err = (status: number, code: string, message: string) => json(status, { error: { code, message } });
const acct = (u: AdminUser): Account => ({ id: u.id, username: u.username, admin: u.admin, ai: u.ai, status: u.status });
const byToken = (req: Request) => {
  const m = /^Bearer mock:(.+)$/.exec(req.headers.get('Authorization') ?? '');
  return m ? users.find((u) => u.username === m[1]) ?? null : null;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fakeApi(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  await sleep(350);
  if (has('down')) throw new TypeError('Failed to fetch');
  if (path === '/api/status') {
    const me = byToken(req);
    if (!me) return err(401, 'unauthorized', 'Your session ended.');
    const admin = me.admin ? {
      pendingCount: users.filter((u) => u.status === 'pending').length, signupMode,
      push: { publicKey: has('nopush') ? null : FAKE_KEY, devices: pushDevices.size },
    } : undefined;
    return json(200, { ok: true, version: 'mock000', configured: { sync: true, speech: true, talk: true, ownKeys: true }, budget: { month: '2026-12', spentUsd: 0.42, capUsd: 2, warn: false, blocked: false }, account: acct(me), ...(admin ? { admin } : {}) });
  }
  if (path === '/api/auth') {
    const body = (await req.json()) as AuthRequest;
    if (body.action === 'signup' || body.action === 'login') {
      if (has('limit')) return err(429, 'limit', 'Too many tries.');
      const username = body.username.trim().toLowerCase();
      if (body.action === 'signup') {
        if (has('closed')) return err(429, 'limit', 'Sign-ups are closed for now');
        const admin = !!body.legacyCode && !users.some((u) => u.admin);
        if (signupMode === 'closed' && !admin) return err(403, 'forbidden', 'Sign-ups are closed right now');
        if (username === 'taken' || users.some((u) => u.username === username)) return err(409, 'conflict', 'That username is taken');
        const status: AdminUser['status'] = admin || signupMode === 'open' ? 'active' : 'pending';
        const u = { id: `u_${username}`, username, admin, ai: admin, status, created: Date.now(), lastSeen: Date.now(), events: 0, password: body.password };
        users.unshift(u);
        return json(200, { token: `mock:${username}`, account: acct(u), ...(admin ? { migrated: 1234 } : {}) });
      }
      const u = users.find((x) => x.username === username);
      if (body.password === 'wrongpass') return err(401, 'unauthorized', 'Wrong username or password');
      const found = u ?? { id: `u_${username}`, username, admin: username === 'alex', ai: username === 'alex', status: (username.startsWith('pending') ? 'pending' : 'active') as AdminUser['status'], created: Date.now(), lastSeen: Date.now(), events: 0, password: body.password };
      if (!u) users.unshift(found);
      return json(200, { token: `mock:${username}`, account: acct(found) });
    }
    const me = byToken(req);
    if (!me) return err(401, 'unauthorized', 'Your session ended.');
    if (body.action === 'me' || body.action === 'logout') return json(200, { account: body.action === 'me' ? acct(me) : null });
    if (body.action === 'password') {
      if (body.oldPassword === 'wrongpass') return err(401, 'unauthorized', 'Wrong password');
      me.password = body.newPassword;
      return json(200, { account: acct(me) });
    }
    if (body.action === 'delete-me') {
      if (me.admin) return err(403, 'forbidden', "The admin account can't be deleted.");
      if (body.password === 'wrongpass') return err(401, 'unauthorized', 'Wrong password');
      users.splice(users.indexOf(me), 1);
      return json(200, { account: null });
    }
    return err(400, 'bad-request', 'Unknown action');
  }
  if (path === '/api/admin') {
    const me = byToken(req);
    if (!me) return err(401, 'unauthorized', 'Your session ended.');
    if (!me.admin || has('notadmin')) return err(403, 'forbidden', 'Admins only');
    if (has('error')) return err(500, 'upstream', 'Redis said no');
    const body = (await req.json()) as AdminRequest;
    if (body.action === 'list') return json(200, { users: has('empty') ? [] : users.map(({ password: _p, ...u }) => u) });
    if (body.action === 'set-signup-mode') { signupMode = body.mode; return json(200, { ok: true, signupMode }); }
    if (body.action === 'push-subscribe') {
      if (has('nopush')) return err(503, 'not-configured', 'Notifications need the VAPID keys on the server.');
      pushDevices.add(body.subscription.endpoint);
      return json(200, { ok: true, devices: pushDevices.size });
    }
    if (body.action === 'push-unsubscribe') { pushDevices.delete(body.endpoint); return json(200, { ok: true, devices: pushDevices.size }); }
    if (body.action === 'push-test') return json(200, { ok: true, sent: pushDevices.size, devices: pushDevices.size }); // nothing is really sent
    const u = users.find((x) => x.id === body.userId);
    if (!u) return err(400, 'bad-request', 'No such user');
    if (body.action === 'approve') { u.status = 'active'; return json(200, { ok: true }); }
    if (body.action === 'set-ai') {
      if (u.status === 'pending') return err(400, 'bad-request', 'Approve the account first.');
      u.ai = body.ai; return json(200, { ok: true });
    }
    if (body.action === 'reset-password') { u.password = body.password; return json(200, { ok: true }); }
    if (body.action === 'delete') {
      if (u.admin) return err(403, 'forbidden', "The admin can't be deleted");
      users.splice(users.indexOf(u), 1);
      return json(200, { ok: true });
    }
    return err(400, 'bad-request', 'Unknown action');
  }
  // §14 own keys: the key check and Talk / Speaking with the learner's key (all fake)
  const antKey = req.headers.get(OWN_KEY_HEADERS.anthropicKey);
  const spKey = req.headers.get(OWN_KEY_HEADERS.speechKey);
  const spRegion = req.headers.get(OWN_KEY_HEADERS.speechRegion);
  const mode = new URL(req.url).searchParams.get('mode');
  if (path === '/api/talk' && antKey) {
    const me = byToken(req);
    if (!me) return err(401, 'unauthorized', 'Your session ended.');
    if (me.status === 'pending') return err(403, 'pending', 'Your account is waiting for approval. Your own keys work once the admin approves it.');
    if (/bad/i.test(antKey)) return err(400, 'key-rejected', 'Anthropic didn’t accept this key (wrong, disabled or deleted).');
    if (mode === 'test') return json(200, { ok: true, service: 'anthropic', detail: 'claude-haiku-5-5' });
    const body = (await req.json()) as { messages: { role: string }[] };
    const n = body.messages.filter((m) => m.role === 'user').length;
    return json(200, {
      reply: n === 1 ? '好的！要大杯還是中杯？' : '沒問題。還需要什麼嗎？', correction: null, left: 40 - n,
      usage: { inputTokens: 1200, outputTokens: 60, costUsd: 0.00015 }, budget: null, ownKey: true,
    });
  }
  if (path === '/api/speech' && spKey) {
    const me = byToken(req);
    if (!me) return err(401, 'unauthorized', 'Your session ended.');
    if (me.status === 'pending') return err(403, 'pending', 'Your account is waiting for approval. Your own keys work once the admin approves it.');
    if (/bad/i.test(spKey) || spRegion === 'westus') return err(400, 'key-rejected', `Azure didn’t accept this key for the region “${spRegion}”. Check the key and its region.`);
    if (mode === 'test') return json(200, { ok: true, service: 'speech', detail: spRegion });
    if (mode === 'stt') return json(200, { mode: 'stt', text: '我要一杯珍珠奶茶', confidence: 0.92 });
    const ref = new URL(req.url).searchParams.get('ref') ?? '';
    return json(200, { mode: 'score', recognized: ref, accuracy: 86, fluency: 90, completeness: 100, pron: 88, words: [...ref].map((c) => ({ text: c, accuracy: 88, error: 'None' })) });
  }
  return err(503, 'not-configured', 'Not in the mock preview.');
}

// §13 A fake browser for "Notify me about new sign-ups" (see the modes above). Nothing is ever sent.
let thisDevice: PushSubscriptionData | null = has('push-on')
  ? { endpoint: 'https://web.push.apple.com/this-device', expirationTime: null, keys: { p256dh: 'mock', auth: 'mock' } } : null;
Object.assign(pushDriver, {
  support: () => (has('ios') ? 'ios-home-screen' : 'ok'),
  permission: () => (has('denied') ? 'denied' : thisDevice ? 'granted' : 'default'),
  requestPermission: async () => (has('denied') ? 'denied' : 'granted'),
  current: async () => thisDevice,
  subscribe: async () => (thisDevice = { endpoint: 'https://web.push.apple.com/this-device', expirationTime: null, keys: { p256dh: 'mock', auth: 'mock' } }),
  unsubscribe: async () => { const e = thisDevice?.endpoint ?? null; thisDevice = null; return e; },
} satisfies typeof pushDriver);

const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  return new URL(req.url).pathname.startsWith('/api/') ? fakeApi(req) : realFetch(input, init);
};

// `mock.html?pack=real`: the real content pack (public/content) with a few hundred started words, for My words.
async function engineFor() {
  if (!/(?:^|[?&])pack=real\b/.test(location.search)) return createMockEngine();
  const get = (f: string) => fetch(`/content/${f}`).then((r) => r.json());
  const manifest = await get('manifest.json');
  const [words, sentences, chars] = await Promise.all([get(manifest.files.words), get(manifest.files.sentences), get(manifest.files.chars)]);
  return createMockEngine({ manifest, words, sentences, chars, wallSeed: 460 });
}

void engineFor().then((engine) => createRoot(document.getElementById('root')!).render(<App engine={engine} />));
