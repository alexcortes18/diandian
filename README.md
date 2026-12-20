# 點點 Diǎndiǎn

**My personal Anki × Duolingo app for learning Taiwan Mandarin.**

Anki's spaced repetition decides *what* to study each day. Duolingo-style game design makes it *fun* to come back every day. Everything is tuned for one learner: Traditional characters, Taiwan pronunciation and vocabulary, and pinyin with tone colors (zhuyin optional). It's a web app (PWA) that I install on my Mac and iPhone. It works offline and syncs between the two.

> Personal project, still changing often. You log in with a username and password; each account has its own progress, synced across your devices.

## What it does

| | |
|---|---|
| **Cards (the Anki part)** | FSRS-6 spaced repetition over the full TOCFL vocabulary list: **7,186 words**, Novice 1 → Level 5. A word climbs a ladder of card types as you learn it: flip card → "what does it mean?" → listen & pick → tone game → English → hanzi → build the word → fill the blank. Most cards grade themselves, so there's no Again/Hard/Good/Easy to think about. |
| **Decks** | Due today (reviews and new words, mixed) · My red words · By TOCFL level · By topic (food, school, travel …), with New / Learning / Due counts like Anki. |
| **Fun (the Duolingo part)** | XP, a 🔥 combo for right answers in a row, a daily streak, a daily goal ring, a match-pairs bonus round every ~10 cards, confetti at the end of a session, and optional sounds. |
| **Reading help that fades** | Pinyin shows only on words you don't know yet, and disappears as each word sticks. Hover or tap any word or character to see its pinyin and meaning, and mark it **Know** (green) or **Don't know** (red). Red words go into your cards. |
| **Level** | A CEFR estimate (A1–C2) for each skill (listening, reading, speaking, writing) from short adaptive tests modelled on TOCFL and HSK. Retake any skill whenever you like. |
| **Speaking & Talk** | Optional. Pronunciation and tone scoring (Azure Speech) and role-play conversations (Claude). Both are off unless their keys are set, with hard spending caps on the server. |
| **My keys** | Anyone approved can paste their own Azure Speech key and Anthropic API key in Settings → My keys, and Talk and Speaking work for them at their own cost, with a Test button and links to where to get a key. Keys stay on that device (removed on sign-out) and pass through the server only with each Talk or Speaking request; they never touch the owner's budget. |
| **Reading** | Sentence cards (⑫ "Read it"): a real sentence where you know every other word, so you practise reading speed and grammar with your own vocabulary. They mix into daily reviews, and the Reading deck adds extra reading that never changes your schedule. |
| **My words** | Every word you've started as a wall of small cards (4 across on a phone). Tap one and it flies forward with its reading, meaning, example and characters; swipe to the next; close and it shrinks back into its spot. Filter by known, learning or red. |
| **Accounts** | Username + password (scrypt-hashed); each account's progress is separate. New sign-ups wait for the admin's approval (they can practise on their device meanwhile) and the admin gets a push notification; sign-ups can also be open or closed. An admin page approves or rejects, resets passwords, deletes users with their data, and decides who may use Talk and Speaking (the paid keys). |
| **Local-first** | All learning data lives on the device (IndexedDB) as an append-only log of answers. A small sync function merges your devices through your account. |

## How it's built

| Part | Tech |
|---|---|
| App | Vite + React 18 + TypeScript, installable PWA (service worker, auto-update) |
| Learning engine | [`ts-fsrs`](https://github.com/open-spaced-repetition/ts-fsrs) (FSRS-6, 90 % target retention); event log replayed in order, so every device computes the same state |
| Server | Vercel functions in `web/api/` (auth, admin, sync, status, speech, talk), Upstash Redis for accounts, sessions and the sync logs |
| Content | A Python build (`content/build.py`, run with `uv`) that turns the word lists and open dictionaries into a JSON content pack plus audio |
| Tests | Vitest (engine, screens, API), plus attack-style review tests in `web/review/` |

```
content/   Python content-pack builder, manual fixes (manual.tsv), stable word ids (ids.tsv), build report
web/       the app: src/engine (learning logic), src/screens, src/ui, api/ (Vercel functions), dev/ (mock preview)
CONTRACTS.md   the spec every part is built against (data model, learning rules, APIs, screens)
```

## Content sources

| Source | Used for | License |
|---|---|---|
| TOCFL 華語八千詞表 2.0 (2024-09-23) | the word list, levels, readings, topics | © 國家華語測驗推動工作委員會 (SC-TOP) |
| CCCC 華語分級詞表 with English | English meanings (1,089 words) | © 國家華語測驗推動工作委員會 (SC-TOP) |
| [CC-CEDICT](https://cc-cedict.org) | the other English meanings | CC BY-SA 4.0 |
| [Tatoeba](https://tatoeba.org) | example sentences (converted to Taiwan Traditional with OpenCC) | CC BY 2.0 FR |
| MOE dictionaries (教育部) | readings of words outside the list | CC BY-ND 3.0 TW |
| [Make Me a Hanzi](https://github.com/skishore/makemeahanzi) | character data | LGPL / Arphic PL |
| macOS voice "Meijia" | word and sentence audio (Novice 1 – Level 2); other levels use the device's voice | generated locally |

The generated content pack (`web/public/content/`) is **not in this repo**, because the TOCFL and CCCC lists can't be redistributed. To build it, put the source files in place and run `cd content && uv run build.py`. `content/report.md` shows what the last build produced.

## Develop

In `web/`:

| Task | Command |
|---|---|
| Run locally | `npm run dev` → http://localhost:5173 |
| Preview with fake data (no content pack needed) | `npm run dev` → http://localhost:5173/dev/mock.html |
| Test | `npm test` · `npm run typecheck` |
| Deploy | `npm run deploy` |

`npm run deploy` deploys straight from this Mac with the Vercel CLI, sending one archive. That way the locally built content pack goes along with the app, and it stays under the free plan's 5,000 file uploads a day. For the same reason, pushing to GitHub does **not** deploy.

Secrets (Upstash, Azure keys) live only in Vercel's encrypted environment variables, never in the code. Passwords are stored only as scrypt hashes, and session tokens only as SHA-256 hashes.

## Run your own copy

1. Build the content pack (see [Content sources](#content-sources)).
2. Deploy `web/` to your own Vercel project.
3. Set the server settings. [`web/.env.example`](web/.env.example) lists them all:

| Setting | What it turns on | Needed? |
|---|---|---|
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | accounts and sync (Upstash Redis; Vercel's Upstash integration adds them) | yes |
| `ACCESS_CODE` | a one-time code to become the admin: open `https://<your-app>/#/welcome?admin-code=<ACCESS_CODE>` and create your account | for the admin |
| `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` | Speaking: pronunciation and tone scoring (the free F0 tier is enough) | optional |
| `AZURE_FOUNDRY_RESOURCE`, `AZURE_FOUNDRY_API_KEY`, `AZURE_FOUNDRY_MODEL`, `AI_ENABLED=true` | Talk: role-play chat with Claude | optional |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | a push notification to the admin's devices when someone signs up (make a key pair with `npx web-push generate-vapid-keys`; the subject defaults to the app's URL) | optional |
| `OWN_KEYS_ENABLED` | people's own keys (Settings → My keys); on unless set to `false` | optional |

Add them in Vercel (Settings → Environment Variables, or `npx vercel env add NAME`). For the server functions on your machine, copy the example to `web/.env.local` and run `npx vercel dev`. Every `.env*` file except the example is git-ignored, so your keys never end up in the repo.

A missing setting only turns off its own feature; the app still works offline. New accounts wait for the admin's approval before they sync (Settings → Sign-ups: Open, Needs approval or Closed). Sign-ups are rate-limited and capped at 25 accounts. Spending has hard limits on the server:
- Talk is capped by `AI_CAP_USD`: $2 a month by default, $5 at most.
- Speaking is capped at 20 minutes a day and 4.5 hours a month, to stay inside Azure's free tier.

You don't need any AI keys on the server for people to use Talk and Speaking: each person can add their own in **Settings → My keys** (an Azure Speech key + region, an Anthropic API key from console.anthropic.com). Those requests are billed to them, never count against the caps above, and have their own per-person limits (Talk 10 messages a minute and 200 a day, Speaking 20 a minute and 300 a day). Talk with an own key uses Claude Haiku 5.5 directly on the Anthropic API.

## License

The code is under the [MIT License](LICENSE). The word lists, dictionaries and sentences keep their own licenses (see [Content sources](#content-sources)) and aren't part of this repo.

---

Built with [Claude Code](https://claude.com/claude-code).
