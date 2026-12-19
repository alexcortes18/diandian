// Dev-only preview with the mock engine (no network, no IndexedDB): `npm run dev` → http://localhost:5173/dev/mock.html
// Not part of the build (vite builds index.html only). Settings persist in localStorage 'diandian.mock.settings'.
// /api/auth, /api/admin and /api/status are faked below (this page only, never in the app) so the sign-in and Users
// screens work. Log in with any username and a password of 8+ characters ("wrongpass" → wrong password; username
// "taken" → taken on sign-up). localStorage 'diandian.mock.api' = 'down' (server unreachable), 'closed' (sign-ups
// closed), 'limit' (too many tries), 'notadmin' (403 on /api/admin), 'empty' (no users), 'error' (500 on /api/admin).
import { createRoot } from 'react-dom/client';
import '../src/styles.css';
import { App } from '../src/app';
import type { Account, AdminRequest, AdminUser, AuthRequest } from '../src/engine/types';
import { createMockEngine } from '../src/ui/mock-engine';

const NOW = Date.now();
const H = 3_600_000, D = 24 * H;
const users: (AdminUser & { password: string })[] = [
  { id: 'u_alex', username: 'alex', admin: true, ai: true, created: NOW - 40 * D, lastSeen: NOW - 4 * 60_000, events: 18_342, password: 'password' },
  { id: 'u_mei', username: 'mei.lin', admin: false, ai: true, created: NOW - 12 * D, lastSeen: NOW - 3 * H, events: 2_410, password: 'password' },
  { id: 'u_sam', username: 'sam_k', admin: false, ai: false, created: NOW - 6 * D, lastSeen: NOW - 2 * D, events: 655, password: 'password' },
  { id: 'u_jo', username: 'jo-ellen', admin: false, ai: false, created: NOW - 2 * D, lastSeen: NOW - 26 * H, events: 48, password: 'password' },
  { id: 'u_new', username: 'newbie24', admin: false, ai: false, created: NOW - 50 * 60_000, lastSeen: null, events: 0, password: 'password' },
];
users.sort((a, b) => b.created - a.created);

const mode = () => { try { return localStorage.getItem('diandian.mock.api') ?? ''; } catch { return ''; } };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const err = (status: number, code: string, message: string) => json(status, { error: { code, message } });
const acct = (u: AdminUser): Account => ({ id: u.id, username: u.username, admin: u.admin, ai: u.ai });
const byToken = (req: Request) => {
  const m = /^Bearer mock:(.+)$/.exec(req.headers.get('Authorization') ?? '');
  return m ? users.find((u) => u.username === m[1]) ?? null : null;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fakeApi(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  await sleep(350);
  if (mode() === 'down') throw new TypeError('Failed to fetch');
  if (path === '/api/status') {
    const me = byToken(req);
    if (!me) return err(401, 'unauthorized', 'Your session ended.');
    return json(200, { ok: true, version: 'mock000', configured: { sync: true, speech: true, talk: true }, budget: { month: '2026-12', spentUsd: 0.42, capUsd: 2, warn: false, blocked: false }, account: acct(me) });
  }
  if (path === '/api/auth') {
    const body = (await req.json()) as AuthRequest;
    if (body.action === 'signup' || body.action === 'login') {
      if (mode() === 'limit') return err(429, 'limit', 'Too many tries.');
      const username = body.username.trim().toLowerCase();
      if (body.action === 'signup') {
        if (mode() === 'closed') return err(429, 'limit', 'Sign-ups are closed for now');
        if (username === 'taken' || users.some((u) => u.username === username)) return err(409, 'conflict', 'That username is taken');
        const admin = !!body.legacyCode && !users.some((u) => u.admin);
        const u = { id: `u_${username}`, username, admin, ai: admin, created: Date.now(), lastSeen: Date.now(), events: 0, password: body.password };
        users.unshift(u);
        return json(200, { token: `mock:${username}`, account: acct(u), ...(admin ? { migrated: 1234 } : {}) });
      }
      const u = users.find((x) => x.username === username);
      if (body.password === 'wrongpass') return err(401, 'unauthorized', 'Wrong username or password');
      const found = u ?? { id: `u_${username}`, username, admin: username === 'alex', ai: username === 'alex', created: Date.now(), lastSeen: Date.now(), events: 0, password: body.password };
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
    if (!me.admin || mode() === 'notadmin') return err(403, 'forbidden', 'Admins only');
    if (mode() === 'error') return err(500, 'upstream', 'Redis said no');
    const body = (await req.json()) as AdminRequest;
    if (body.action === 'list') return json(200, { users: mode() === 'empty' ? [] : users.map(({ password: _p, ...u }) => u) });
    const u = users.find((x) => x.id === body.userId);
    if (!u) return err(400, 'bad-request', 'No such user');
    if (body.action === 'set-ai') { u.ai = body.ai; return json(200, { ok: true }); }
    if (body.action === 'reset-password') { u.password = body.password; return json(200, { ok: true }); }
    if (body.action === 'delete') {
      if (u.admin) return err(403, 'forbidden', "The admin can't be deleted");
      users.splice(users.indexOf(u), 1);
      return json(200, { ok: true });
    }
    return err(400, 'bad-request', 'Unknown action');
  }
  return err(503, 'not-configured', 'Not in the mock preview.');
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  return new URL(req.url).pathname.startsWith('/api/') ? fakeApi(req) : realFetch(input, init);
};

createRoot(document.getElementById('root')!).render(<App engine={createMockEngine()} />);
