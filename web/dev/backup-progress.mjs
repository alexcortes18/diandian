// Read-only: copy the 點點 sync log from Upstash into a local JSON backup and print a summary.
// usage (in web/): npx vercel env pull /tmp/dd.env --environment=production --yes && node dev/backup-progress.mjs /tmp/dd.env ../../backups/diandian-progress-$(date +%F).json && rm /tmp/dd.env
// Keep backups outside this repo: they are personal data.
import { readFileSync, writeFileSync } from 'node:fs';
const [envFile, outFile] = process.argv.slice(2);
const env = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l))
  .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')]; }));
const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL).replace(/\/$/, '');
const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
const cmd = async (c) => {
  const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(c) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
};
let cursor = '0'; const keys = [];
do { const [c, ks] = await cmd(['SCAN', cursor, 'MATCH', 'dd:*', 'COUNT', '1000']); cursor = c; keys.push(...ks); } while (cursor !== '0');
const logs = keys.filter((k) => k.startsWith('dd:log:'));
const out = { exportedAt: new Date().toISOString(), source: 'Upstash diandian-sync', logs: {} };
for (const k of logs) {
  const n = await cmd(['LLEN', k]); const items = [];
  for (let i = 0; i < n; i += 1000) items.push(...(await cmd(['LRANGE', k, String(i), String(Math.min(i + 999, n - 1))])));
  const epoch = await cmd(['GET', k.replace('dd:log:', 'dd:epoch:')]);
  out.logs[k] = { epoch, events: items.map((s) => { try { return JSON.parse(s); } catch { return s; } }) };
}
writeFileSync(outFile, JSON.stringify(out, null, 1));
console.log('keys:', keys.map((k) => k.replace(/:[^:]*$/, ':…')).filter((v, i, a) => a.indexOf(v) === i).join(' '));
for (const [k, { events }] of Object.entries(out.logs)) {
  const ev = events.filter((e) => e && typeof e === 'object');
  const kinds = {}; const days = new Set(); const devices = new Set(); const words = new Set();
  for (const e of ev) { kinds[e.kind] = (kinds[e.kind] ?? 0) + 1; days.add(new Date(e.ts).toLocaleDateString('en-CA', undefined)); devices.add(e.deviceId); if (e.cardId) words.add(e.cardId.split(':')[0]); }
  const ts = ev.map((e) => e.ts).sort((a, b) => a - b);
  console.log(`${k.replace(/log:.*/, 'log:…')}: ${ev.length} events · ${devices.size} device(s) · ${words.size} words/items · days ${[...days].sort().join(', ')}`);
  console.log('  kinds:', JSON.stringify(kinds));
  console.log('  first', new Date(ts[0]).toISOString(), '· last', new Date(ts.at(-1)).toISOString());
}
