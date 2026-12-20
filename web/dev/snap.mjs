// Dev-only: screenshot the mock preview in headless Chrome.
// usage: node dev/snap.mjs <outDir> <name> <hash> [phone|mac|wide] [settingsJSON] [step...]
//   e.g. node dev/snap.mjs /tmp/shots home '#/today' mac '{"theme":"mist"}'
// Needs `npx vite --port 5199` running. phone = 390×844, mac = 1440×900, wide = 1920×1080.
// Settings default to a signed-in admin (fake token "mock:alex"); sign-in screen: '{"onboarded":false,"token":null,"account":null}'.
// Steps: "Text" clicks the first visible button/link starting with Text · "$css" clicks that element ·
//   "#id=value" types value into that input · "~ms" waits · "?js" prints the value of that expression. Env API_MODE sets the fake server mode (see dev/mock-main.tsx).
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';

const [OUT, NAME, HASH = '#/today', SIZE = 'mac', SETTINGS = '{}', ...CLICKS] = process.argv.slice(2);
const BASE = process.env.BASE ?? 'http://localhost:5199/dev/mock.html';
const SIZES = { phone: [390, 844, true], mac: [1440, 900, false], wide: [1920, 1080, false] };
const [W, H, MOBILE] = SIZES[SIZE] ?? SIZES.mac;
const PORT = 9400 + Math.floor(Math.random() * 400);
mkdirSync(OUT, { recursive: true });
const prof = `${OUT}/.profile-${PORT}`;
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${prof}`, '--hide-scrollbars',
  '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=en-US', 'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, id = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
try {
  for (let i = 0; i < 60 && !ws; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
      }
    } catch { /* not up yet */ }
    if (!ws) await sleep(200);
  }
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: MOBILE });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: BASE });
  await sleep(1200);
  const ALEX = { id: 'u_alex', username: 'alex', admin: true, ai: true };
  const s = { onboarded: true, token: 'mock:alex', account: ALEX, accessCode: null, ...JSON.parse(SETTINGS) };
  await evaluate(`localStorage.setItem('diandian.mock.settings', ${JSON.stringify(JSON.stringify(s))}); localStorage.setItem('diandian.mock.api', ${JSON.stringify(process.env.API_MODE ?? '')}); localStorage.removeItem('diandian.offline'); 1`);
  await evaluate(`location.replace(${JSON.stringify(BASE + '?r=1' + HASH)}); 1`);
  await sleep(1800);
  if (process.env.DEBUG) console.log(await evaluate(`localStorage.getItem('diandian.mock.settings') + ' ' + location.href + ' ' + document.body.innerText.slice(0, 80)`));
  for (const t of CLICKS) {
    if (t.startsWith('~')) { await sleep(Number(t.slice(1)) || 500); continue; }
    if (t.startsWith('?')) { console.log(await evaluate(t.slice(1))); continue; }
    if (t.startsWith('$')) {
      await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(t.slice(1))}); if (el) el.click(); return !!el; })()`);
    } else if (/^#[\w-]+=/.test(t)) {
      const i = t.indexOf('=');
      await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(t.slice(0, i))}); if (!el) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(t.slice(i + 1))});
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); return true; })()`);
      await sleep(150);
      continue;
    } else {
      await evaluate(`(() => { const el = [...document.querySelectorAll('button, a, [role=button]')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(t)}) && b.offsetParent !== null); if (el) el.click(); return !!el; })()`);
    }
    await sleep(600);
  }
  await sleep(400);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${OUT}/${NAME}.png`, Buffer.from(r.result.data, 'base64'));
  console.log(`${OUT}/${NAME}.png`);
} finally {
  ws?.close();
  chrome.kill();
  await sleep(300);
  rmSync(prof, { recursive: true, force: true });
}
