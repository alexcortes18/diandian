# 點點 Diǎndiǎn · app

Personal Taiwan-Mandarin app: a web app (PWA) on Vercel, installed on iPhone and Mac.
Design: `../App Design/` · Build plan: `../App Design/Build-Plan.md` · Contracts: [CONTRACTS.md](CONTRACTS.md)

| Folder | What | Run |
|---|---|---|
| `content/` | Python, builds the content pack once on the Mac | `cd content && uv run build.py` |
| `web/` | the app (Vite + React + TypeScript) and the Vercel functions in `web/api/` | `cd web && npm run dev` |

| Task | Command (in `web/`) |
|---|---|
| Develop | `npm run dev` → http://localhost:5173 |
| Test | `npm test` · `npm run typecheck` |
| Deploy | `npm run deploy` (one archive upload: the free plan allows only 5,000 file uploads a day) |

Production: https://diandian-zh.vercel.app (also https://diandian-blush.vercel.app) (the access code is entered once per device).
Secrets live only in Vercel environment variables (`npx vercel env ls`).
