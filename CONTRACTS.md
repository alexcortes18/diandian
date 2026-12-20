# 點點 Diǎndiǎn · contracts

Agents build in parallel against this file and `web/src/engine/types.ts`, the typed form of the same rules. Both are owned by the orchestrator. If something here is wrong or missing, keep working with a local workaround and put the change you need in your final report. Do not edit either file.

Design source of truth: `../App Design/` (Design-Book.html, `mockups/src/*.html` + `style.css`, `mockups/design-notes.md`, `architecture/architecture.md` §e–§g). Where they disagree with this file, this file wins.

## 0. Ownership and house rules

| Path | Owner |
|---|---|
| `content/**`, `web/public/content/**` | A · Content |
| `web/src/engine/**` (except `types.ts`) | B · Engine |
| `web/src/app.tsx`, `main.tsx`, `styles.css`, `web/src/ui/**`, `web/src/screens/**`, `web/public/icons/**` | C · Interface |
| `web/api/**`, `web/src/voice/**` | D · Cloud & voice |
| `CONTRACTS.md`, `web/src/engine/types.ts`, `web/src/fixtures/**`, `package.json`, `vite.config.ts`, `tsconfig.json`, `vercel.json`, `index.html`, `README.md` | Orchestrator |

- Write only inside your own paths. Reading anything is fine.
- **No new npm dependencies.** Everything planned is already installed (see `web/package.json`). If you truly need one, stop and say so in your report. Python dependencies for `content/` are A's choice (managed with `uv`).
- **No git commits, no deploys.** The orchestrator commits and deploys.
- **No secrets** in code, tests, logs or reports. Keys live only in Vercel environment variables.
- Run `npm run typecheck` and `npm test` in `web/` before you finish; both must pass for your files.
- Tests sit next to the code: `foo.ts` → `foo.test.ts`. **In `web/api/` tests must be named `_foo.test.ts`** (Vercel turns every non-underscore file in `api/` into an endpoint). Vitest; default environment is `node`; React tests start with `// @vitest-environment jsdom`; IndexedDB tests `import 'fake-indexeddb/auto'`.
- `web/src/fixtures/pack/` is a 15-word sample pack in the real format. Use it in tests and while the real pack isn't ready. A copy sits in `web/public/content/` until A writes the real pack there.

## 1. Content pack (A writes, B loads, C shows)

Served from `/content/`. Types: `Manifest`, `Word`, `Sentence`, `Token`, `CharInfo`.

| File | What |
|---|---|
| `manifest.json` | version, levels, counts, file names, `audioBase`. Always fetched fresh. |
| `words.<version>.json` | `Word[]`, every TOCFL 2.0 word (7 levels, ≈ 7.5k entries after merging). |
| `sentences.<version>.json` | `Sentence[]`. Target: ≥ 2 sentences for every Novice 1 – Level 2 word, as many as validate for higher levels. |
| `chars.<version>.json` | `CharInfo[]`, basic in Wave 1 (readings, radical, parts, first level). Strokes in Wave 2. |
| `audio/w/<wordId>.m4a`, `audio/s/<sentenceId>.m4a` | Mac voice Meijia, mono AAC. Wave 1: words and their listed sentences for levels 0–3 (Novice 1 – Level 2). Others: `audio: false`, the app uses the device voice. |

Rules:
- **Ids are stable forever.** `content/ids.tsv` (committed) maps a word key (`hanzi|pinyin-numbered|pos-group`) → `w00001…` and a sentence key (its Traditional text) → `s000001…`. Rebuilds only append. Answer history points at these ids, so renumbering would lose it.
- **Readings:** TOCFL pinyin is the authority. Taiwan readings everywhere (垃圾 lèsè, 和 hàn as "and" when TOCFL says so). Readings for Han text outside the list come from the MOE dictionary data, never from CC-CEDICT's main reading.
- **Characters:** Traditional only, Taiwan usage. Reject or convert Simplified (OpenCC `s2twp`), reject sentences using a mainland term from the TOCFL sheet `兩岸常用詞語差異表`.
- **Alignment:** `syl`, `tones`, `zhuyin` have one entry per code point of `hanzi` (or of `Token.t`). Neutral tone = 5 and no mark in pinyin, `˙` first in zhuyin. Non-Han code point: `""` and tone 0.
- **Sentence level** ≤ the word's level + 1 for sentences listed under a word.
- Source list: `../華語八千詞(內含注音字型檔)/華語八千詞表20240923.xlsx` (ignore the `~$` lock file) and `../Chinese with English definition.xls` (CCCC: 正體字, 漢拼, 詞性, 英文). Both are read-only originals.
- `content/report.md` lists counts, words without meaning, rejected sentences by reason, readings that were changed, and the pack size.

## 2. Answer log (B writes and replays, D stores)

Type: `AnswerEvent`. Append-only; never edited, never deleted.

- Card state = replay of **all** events (local + synced) sorted by `(ts, id)`, through ts-fsrs (FSRS-6, desired retention 0.90, short-term learning steps on). Merging two devices therefore never conflicts. Duplicate ids are ignored.
- Card id = `${wordId}:${type}`. A card exists once its first event exists.
- `deviceId`: random, made on first run, stored on the device, never synced as a setting.
- **Study day** starts at 04:00 local time.
- **Talk:** a finished chat (≥ 3 learner messages) is one `talk` event with `cardId` `${chatId}:talk` (chatId ≤ 32 of `A–Z a–z 0–9 _ -`) and `data {scenario, messages}`. It completes the Talk step and counts its minutes (capped at 30). Added after Wave 1.
- **Peek:** a `peek` event on the word's recog card. If a word was peeked since its last review, the next review of any of its cards is capped at Hard (2) and marked `peeked: true`.
- **Practice (§10 ⑫):** extra reading in the Read sentences deck is one `practice` event on the word's recog card: `ex: 'read'`, no grade, `data { s: sentenceId, ok, combo }`. It counts as an answer for the day (daily card goal, minutes, XP, combo, streak) and nothing else: no FSRS review, no sibling burying, no plan Review count, peek cap and marks untouched. Clients before ⑫ drop `practice` events when they pull them (unknown kind); only their XP/answer counts differ.

## 3. Learning rules (B implements, C shows)

**Card types unlock per word** (from the recog card's stability S):

| Type | Unlocks when | Screen |
|---|---|---|
| `recog` | word introduced | 11 Word (intro), then 02a/02b Review |
| `listen` | recog S ≥ 2 days | 05 Listening |
| `cloze` | recog S ≥ 4 days and the word has a sentence | 04 Fill blank |
| `speak` | recog S ≥ 4 days (Wave 2 needs `/api/speech`) | 03 Speaking |
| `recall`, `write` | not in Wave 1 | |

After a review, the word's other card types wait until the next study day (sibling burying). Learning steps of the same card may come back in the same session.

**Outcome → grade:**

| Outcome | 1 Again | 2 Hard | 3 Good | 4 Easy |
|---|---|---|---|---|
| `intro` | | **Shaky** (`rusty`, "I know it but need to review it"; swipe ↑): learning steps, back in a few minutes, then a short interval | **Didn't know** (`known: false`, swipe ←: enters learning steps) | **Knew it** (`known: true`, swipe →) |
| `flip` | self-graded | | | |
| `choice` (cloze) | wrong | right with hint, or > 15 s | right | never |
| `choice` (listen) | wrong | right after ≥ 2 replays, or at 0.8× | right | right, first play, < 3 s |
| `speak` | score < 60 or tones < 0.5 | < 75 or tones < 0.8 | < 90 | ≥ 90 and all tones right |
| `verify` | no → back to Learning | | yes (verified) | |

Then the peek cap (§2). A card the learner moves past without an answer (e.g. Speaking without the speech key) is skipped with `Session.skip(card)` and stays due. "I know it" and "Rusty" words do not count toward `newPerDay`; at most `3 × newPerDay` intros per day.

**Reading support (fading pinyin),** from the recog card, first match wins:

| Support | Rule | Display |
|---|---|---|
| `full` | no card; Learning/Relearning; S < 3 d; or ≥ 2 peeks in 7 days on a word that would be `none` | pinyin shown |
| `none` | Review, S ≥ 21 d and retrievability R ≥ 0.85 today; or seeded and verified | hidden, space kept; tap/hold peeks |
| `faint` | any other Review card | 30% opacity; tap brightens |

Reading mode `pinyin` shows everything, `hanzi` hides everything (peek still works), `auto` uses the table. Placement and checkpoint tests always use `hanzi`.

**Today plan (60 min):**

| Step | Minutes | Content |
|---|---|---|
| Review | 20 | due cards of all unlocked types, lowest retrievability first, types interleaved; cap ≈ 100 cards |
| New words | 15 | `newPerDay` (20) intros at the frontier: lowest level first, then topic, then list order. Throttle to 5 when tomorrow's forecast is > 150 due, to 0 when > 250 |
| Speaking | 10 | due speak cards + today's learning words; `available` only when `/api/status` says speech is configured |
| Talk | 15 | one chat; `available` only when talk is configured and AI is on |

Time per item for estimates: intro 30 s, flip 8 s, cloze/listen 12 s, speak 20 s. `minutesDone` = sum of answer times (each capped at 60 s).

**Sync timing (client):** on start, when the app goes to the background, after each session, every 5 minutes while open and online, and after 20 unsynced events. Back off on errors. Never blocks the UI.

## 4. Function APIs (D builds, B and the voice client call)

Vercel functions in `web/api/`, Web-standard handlers (`export async function GET/POST(request: Request): Promise<Response>`). Files starting with `_` are helpers, not endpoints. Inside `api/`, relative imports use the `.js` extension, and imports from `../src` are `import type` only.

Every request carries `X-Access-Code`. Order of checks in every handler (`_guard.ts`): access code (401) → body size (413) → configured (503) → limits (429 / 402) → work → upstream retry once (502).

| Endpoint | Request | Response | Notes |
|---|---|---|---|
| `GET /api/status` | – | `StatusResponse` | Also how the app checks an access code. |
| `POST /api/sync` | `SyncRequest` | `SyncResponse` | Stores events append-only in Upstash Redis. Invalid events come back in `rejected` (the rest are stored). Cursors are `c2.<epoch>.<n>`; a cursor from another epoch (store reset) gets `reset: true` and the client re-uploads everything. Events dated before 2026 or > 24 h ahead of the server are rejected (free plan, via the Vercel Marketplace). Blob's Hobby limit of 2,000 writes/month was too tight. |
| `POST /api/speech?mode=score&ref=…` / `?mode=stt` | WAV body | `SpeechScore` / `SpeechText` | Azure Speech short-audio REST, `zh-TW`, pronunciation assessment. ≤ 15 s per clip, ≤ 300 calls/day, ≤ 20 min/day and ≤ 4.5 h/month of audio (`SPEECH_DAY_SECONDS`, `SPEECH_MONTH_SECONDS`), inside the F0 free tier. |
| `POST /api/talk` | `TalkRequest` | `TalkResponse` | Claude Haiku 5.5 on Azure Foundry. Guardrails below. |

Environment variables (Vercel, encrypted): `ACCESS_CODE` (set), `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION`, `AZURE_FOUNDRY_RESOURCE`, `AZURE_FOUNDRY_API_KEY`, `AZURE_FOUNDRY_MODEL` (deployment name), `AI_CAP_USD` (default 2, never above 5), `AI_ENABLED` (only `true/1/yes/on` or unset = on; **set to `false` on 2026-12-18: Talk stays off until Alex turns it on**), plus the Redis REST vars the Upstash integration adds (`KV_REST_API_URL`, `KV_REST_API_TOKEN`), and (§13, optional) `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` for push notifications to the admin. Sync, Speech and Talk need Redis for the log, the daily limits and the cap; without it they answer 503. Missing key → that endpoint answers 503 `not-configured`, and `/api/status` reports it.

**Talk guardrails (approved by Alex, all required):**
- Monthly cap `AI_CAP_USD` = $2, counted on the server from real token usage (both calls). Refuse with 402 when spent + this message's worst case would pass the cap. `warn` at 80%.
- Per learner message: one reply call (`max_tokens` ≈ 300, thinking off) + one correction call (small, JSON). At most one retry per call, only on 429/5xx/timeout.
- 40 learner messages per chat (count on the server by `chatId`) → 429. Also ≤ 200 learner messages per day and ≤ 10 per minute → 429.
- No background jobs, no tools, no streaming loops. `AI_ENABLED=false` turns Talk off on the server; the app's AI switch turns it off on the client.
- Replies: Traditional characters, Taiwan Mandarin, at the learner's level, ≤ 2 short sentences, use the target words naturally.
- §14: a request with the learner's own key skips the money guardrails above (the learner pays) and has per-user limits instead.

## 5. Voice (D builds, C uses)

Exact exports, so screens and voice code meet without waiting for each other:

```ts
// src/voice/record.ts — 16 kHz mono 16-bit PCM WAV via Web Audio (works in iPhone Home Screen apps;
// the AudioContext is created/resumed inside the tap that starts recording)
export function canRecord(): boolean;
export function startRecording(onLevel?: (level0to1: number) => void): Promise<Recording>;

// src/voice/speak.ts — pack audio at 1× / 0.8×; falls back to speechSynthesis (zh-TW voice) when src is null
export function play(src: string | null, opts?: { rate?: 1 | 0.8; fallbackText?: string }): Promise<void>;
export function speakText(text: string, rate?: number): Promise<void>;
export function stopAudio(): void;
export function prefetchAudio(urls: string[]): Promise<void>; // warms the offline cache (plain fetch, ≤ 4 at a time)

// src/voice/api.ts — never throws; offline → { ok: false, status: 0, error: { code: 'upstream', … } }
export function getStatus(code: string): Promise<ApiResult<StatusResponse>>;
export function scoreSpeech(wav: Blob, ref: string, code: string): Promise<ApiResult<SpeechScore>>;
export function transcribe(wav: Blob, code: string): Promise<ApiResult<SpeechText>>;
export function talk(req: TalkRequest, code: string): Promise<ApiResult<TalkResponse>>;

// src/voice/tones.ts — Wave 1: a stub that returns null; Wave 2: the real on-device tone checker
export function checkTones(pcm: Float32Array, sampleRate: number, expected: Tone[]): ToneResult | null;

// web/api/_scenarios.ts — pure data (no Node imports), imported by /api/talk and by the Talk screen
export const SCENARIOS: Scenario[];
```

Speaking without a speech key: the screen still records and plays back your voice and shows the tone result when available, and says "Scores need the speech key" instead of a score. Talk without an AI key: the scenario list shows, and starting a chat says "Talk needs the AI key".

## 6. Interface rules (C)

- Look: the v2 design (white, one indigo accent `#4F5BD5`, tone colors only on pinyin, no shadows). Port tokens and components from `App Design/mockups/src/style.css`; match the mockups screen by screen.
- One app, two layouts: **phone** below 760 px wide (bottom tab bar, as the 390 px mockups) and **Mac** at 760 px and wider (left sidebar, as `D1-desktop`). Safe areas (`env(safe-area-inset-*)`), `100dvh`, no horizontal scroll, works in light mode; dark mode is optional.
- Hash routes (no router dependency): `#/today`, `#/practice`, `#/talk`, `#/progress`, `#/settings`, `#/session/<mode>`, `#/word/<id>`, `#/summary`, `#/placement`; the sign-in screen shows instead of all routes while signed out.
- Screens get the engine from a React context. Until B's `createEngine()` is merged, use `src/ui/mock-engine.ts` (C's own mock of `Engine`, built on the fixture pack). The orchestrator swaps it for the real engine at integration.
- Fonts: system only (`-apple-system`, `PingFang TC`, `Noto Sans TC` fallback); no web-font downloads, so the app works offline.
- Pinyin sits under the hanzi (`ruby-position: under`), tone-colored; zhuyin optional.

## 7. Sign-in and the level test (Wave 2, Alex's request 2026-12-18)

**First screen = sign-in only.** If the device is signed in, the app opens straight on Today (Home). No other first-run screens.
- Sign-in = the personal access code (password field). It's checked with `GET /api/status`: 200 → signed in (`settings.accessCode` saved, `onboarded: true`), then `engine.sync()` restores history from other devices; 401 → "That code isn't right"; network error / 404 (offline, or the local preview without `/api`) → offer "Continue offline" (device-local flag `diandian.offline` in localStorage; no code saved; Settings offers "Sign in" later).
- Settings shows "Signed in" with **Sign out** (forgets the code on this device and returns to sign-in; local answers stay on the device).
- No name or account fields: the code is the account. Optional name stays in Settings.

**Level test (07 Placement → 08 Results), about 15 minutes, pausable, can be retaken any time.**
- Entry points: a "Find my level · about 15 min" card at the top of Today while no test has been finished; "Resume level test" there while one is paused; **Retake level test** in Settings and in Progress.
- Sections (architecture §g): 1 Vocabulary (yes/no with ~25% pseudowords from `placement.json`, plus a meaning check on ~20% of yes answers; adaptive, EAP on θ; stop at SE < 0.30 or 60 items), 2 Reading (sentence → pick the English meaning; adaptive by level), 3 Listening (hear a sentence → pick the meaning; 2-down-1-up staircase; one replay allowed), 4 Speaking (6 read-aloud sentences across levels; only when `/api/status` says speech is configured, otherwise skipped and the band stays unknown).
- Always hanzi only (no pinyin, no peeking) during the test. "Not sure, skip" on every item.
- Finish writes `seed` events per architecture §g (P(known) ≥ 0.90 → Review S 30 d spread over 60 days, unverified; 0.60–0.90 → S 7 d within 14 days; below → frontier) and one `placement` event with the result, so bands and seeds sync to every device. Never touches cards that already have reviews. Retaking only adds or adjusts unverified seeds.
- Results (08): skill bands (Listening / Reading / Speaking, plus Vocabulary), "≈ N words you already know", "You start at <level>", button "Start learning".

## 8. Hover, peek and Know / Don't know marks (Alex's request 2026-12-18)

Alex: "select or hover over individual characters (or pairs if the word is a pair) and get the pinyin and English meaning; select which ones I know or don't know; the ones I don't know go red, the ones I know go green."

- **Where:** every Chinese text the app shows: sentences (Word, Review back, Fill blank, Listening transcript, Talk bubbles, Summary), headwords, and the level test (Alex chose: meanings show **even before answering** in the test).
- **How:** Mac: hover a word (≈ 250 ms) opens the bubble; moving away closes it; click pins it. iPhone: tap opens, tap elsewhere closes. The bubble shows the word (token) with tone-colored pinyin and meaning, then one row per character (hanzi, pinyin, character meaning from `chars.json`), then two buttons: **Know** (green) and **Don't know** (red), plus "Open word" for list words. Non-list Han tokens show per-character rows only.
- **Peek rule:** opening the bubble records a `peek` only when the word's pinyin was hidden or faint (support `none`/`faint`) and the bubble stayed open ≥ 600 ms or was clicked/tapped. Hovering a word whose pinyin is already visible is free.
- **Marks (`mark` events, synced):**
  - Know on a word with no card → same as "I know it" (Easy intro: Review, comes back in a week or two); doesn't count toward `newPerDay`. On a word with a card → no schedule change.
  - Don't know on a word with no card → the word jumps to the front of the New words queue (most recent mark first). On a word with a Review card → due now (shows in today's Review) and its next grade is capped at Hard.
  - Color = the latest mark; a red word turns green by itself after its next review graded Good or Easy. Unmarked words stay uncolored. `settings.wordColors` (default on) shows or hides the colors; marks still apply.
  - Colors are a soft underline/tint (green `--good`, red `--bad`) that never hides the tone colors of the pinyin.

## 9. Level page: CEFR per skill (Alex's request 2026-12-18)

Alex: "Find my level should be a tab on its own; it's not to do just once but to re-do when I want to be retested. Like an A1–C2 category, for speaking, reading, listening, writing." He chose: Writing = **type what you hear + put words in order**; retest **per skill or all together**.

- **Navigation:** a **Level** item in the Mac sidebar (between Progress and Search) and a 5th tab on the phone (Today · Practice · Talk · Level · Progress). Route `#/level`. Today's "Find my level" card goes away once any test exists; Settings/Progress link to the Level page instead of starting the test directly.
- **Level page:** an overall line (e.g. "A2 overall · ≈ 1,240 words"), then 4 skill cards — **Listening, Reading, Speaking, Writing** — each with the CEFR band (big), the TOCFL level, a 7-step ladder Pre-A1…C2, the date tested, and **Retest** (~5 min). One primary button **Test all skills** (~20 min). A small history list or sparkline per skill from `placementHistory()`. Speaking shows "Needs the speech key" until `/api/status` says speech is configured.
- **CEFR mapping** (official TOCFL ↔ CEFR): Novice 1–2 → Pre-A1, Level 1 → A1, Level 2 → A2, Level 3 → B1, Level 4 → B2, Level 5 → C1, beyond Level 5 → C2 (shown "C1+": the list has no Level 6 words). Overall = median of the measured skills.
- **Per-skill tests:** `engine.placement({ skills: ['writing'] })`. Reading = vocabulary yes/no (with pseudowords) + sentence meaning (this one seeds known words); Listening = staircase (seeds listen cards); Speaking = read-aloud (no seeding); Writing = dictation + word order, adaptive by level (2-down-1-up), ~12–16 items: dictation scored by character accuracy (edit distance after normalizing Simplified → Traditional with `PlacementBank.s2t`, ignoring punctuation/spaces; ≥ 0.9 = right), word order scored exact (partial credit for the longest correct run). A per-skill retest writes a `placement` event with only that skill; `skillLevels()` merges the latest band per skill.
- **Typing:** the dictation item says "Use a Chinese keyboard (Pinyin or Zhuyin)" with a one-line how-to for Mac and iPhone the first time; the input uses `lang="zh-Hant-TW"`.

**Update after the research (`../App Design/research/level-tests.md`, 2026-12-18) — this wins over the §9 bullets above where they differ:**
- Item types modelled on real tests (name in brackets): Listening — pick the meaning [TOCFL listening], pick the right reply [TOCFL 回應], pick the right transcript among near-homophones, short dictation. Reading — yes/no vocabulary with pseudowords (seeds known words; > 25% pseudoword "yes" = invalid, ask to retake), sentence meaning [TOCFL 閱讀], fill-the-gap with 4 words [TOCFL 選詞填空], C-test (type the missing second half of words) for B1+. Writing — type characters from pinyin + meaning [HSK], word order [HSK 連詞成句], dictation. Speaking — repeat what you hear (elicited imitation) [HSK 3.0 聽後重複] + read-aloud pronunciation, scored by `/api/speech`; without the key: CEFR can-do self-assessment only, labelled "self-rated".
- Each skill starts with 3–5 CEFR can-do self-assessment statements (Companion Volume wording, short) to pick the starting level.
- Adaptive rule per skill: item difficulty = word/sentence level; EAP/θ update after each answer; next item near θ; stop when ≥ 12 items and SE stable, or 5 minutes, or 25 items.
- Report a range when uncertain (e.g. "A2–B1"); caps: Listening reliable to A2 (audio only to Level 2; above that device voice → "provisional"), Writing to B1, Speaking to B1, Reading to C1 ("C1+" at the top; C2 not measurable with this list).
- Test all (~20 min): self-assessment → vocabulary → reading → listening → writing → speaking (if key). The Level page shows a four-skill profile, not one number (an "overall" line may show the median as a hint).

## 10. Cards: fun, mixed, auto-graded (Alex's request 2026-12-18)

Alex: "I want to focus on vocabulary: cards, cards, and learn. Something like Anki, a card prompt, and I say yes or no, or answer correctly, or it gives me a question. Make it fun." He saw the 9-screen mockup (`scratchpad/cards-proposal.html`, copied to `App Design/mockups/cards-proposal.html`) and asked for **a combo of everything**.

**One Cards session mixes all card kinds.** `engine.session('cards', { deck })`. The Today plan's Review and New words steps open it (deck `today`); Practice offers decks: Due today · My red words (Don't know marks) · By level · By topic.

**Card ladder** (which kind a due card is shown as; vary so the same kind never appears twice in a row when there's a choice):

| FSRS card | Unlocks | Shown as |
|---|---|---|
| `recog` | introduced | first step after Learn it: ① flip · later learning steps / S < 1 d: ③ meaning or ① flip · S 1–7 d: ③ meaning or ① flip · S > 7 d: ③ meaning (mostly). ⑫ read joins once S ≥ 3 d, ③ was answered right at least once and a readable sentence exists: S 3–7 d ③ 0.4 · ① 0.3 · ⑫ 0.3; S > 7 d ③ 0.55 · ⑫ 0.3 · ① 0.15. No readable sentence → ③ / ① as before |
| `listen` | recog S ≥ 2 d | ⑤ listen & pick (hanzi options) or the existing listen (English options) |
| `tone` | recog S ≥ 3 d | ⑥ tone game |
| `recall` | recog S ≥ 4 d | ④ English → hanzi; once recall S ≥ 10 d and the word has ≥ 2 characters, alternate with ⑦ build |
| `cloze` | as before | fill the blank (kept in the mix) |

**Level-test checks (v0.8.1):** a `verify` card (a placement-seeded word, unverified) is shown like a new word, Anki style (`WordCheckCard`, screens/word.tsx, same faces as the intro): the word alone with a "Check" tag ("Your level test says you know this. Tap to check"); tap or Space flips to the back; then **Didn't know** (swipe ←, key 1 → `verify` known: false, back to learning) or **Knew it** (swipe → or ↑, key 3 → known: true, verified).

**I don't know (v0.7.1):** every quiz card (③ meaning, ④ English → hanzi, ⑤ listen & pick, ⑥ tones, ⑦ build, 04 fill blank, 05 listening) has an **I don't know** button (key 0; ⑥ uses ?) so the learner never has to guess. It sends the card's usual outcome with `correct: false` (⑥: `picked: []`) and `dontKnow: true` → graded **Again**; the screen shows the right answer in green and a calm "Here's the answer" sheet (not the red "Not quite"), then Continue. Event data records `idk: true`. ⑦'s old "Give up" is this button.

New words start with the intro card, Anki style (v0.7): the front shows the word alone ("Know it? Tap to check"); tap or Space flips to the back (reading, meaning, example, characters); then **Didn't know · Shaky · Knew it** (buttons, swipe ← ↑ →, keys 1 2 3; Enter on the back = Didn't know). Swiping from the front answers without checking. "Didn't know" then shows ① flip within the session (learning steps). ① and the intro share one `SwipeCard` (screens/cards.tsx); ①'s Forgot / Got it show their next intervals.

**Auto-grading** (on top of §3; peek cap and Don't-know cap still apply):

| Outcome | 1 Again | 2 Hard | 3 Good | 4 Easy |
|---|---|---|---|---|
| ① flip (swipe) | Forgot (← swipe) | | Got it (→ swipe) | Got it, held / ↑ swipe ("too easy") |
| ③④⑤ choice | wrong | right but > 10 s, or ≥ 2 replays | right | never (multiple choice is easier than recall) |
| ⑥ tone | any syllable wrong (2+ syllables: one wrong → Hard) | one wrong of ≥ 2 | all right | never |
| ⑦ build | ≥ 2 wrong taps or gave up | 1 wrong tap | no mistakes | never |
| ⑫ read (`flip` outcome, `ex: 'read'`) | Didn't get it (← swipe) | | Got it (→ swipe) | ↑ swipe ("too easy") |

**⑫ Read it (Alex's request 2026-12-20).** Alex: sentence cards that build reading speed and grammar, made of words he already knows ("my grammar is limited by vocabulary").
- **Card** `{ kind: 'read', cardId: <word>:recog, word, sentence, intervals, practice? }` (engine/read.ts, screens/read.tsx + read.css). The ① `SwipeCard` with sentence faces. Front: "Read it" tag, the sentence with the normal fading ruby (pinyin only where the word's support says so), the target word tinted (class `em`; its pinyin still fades), no bubbles, "Read it, then tap to check"; a tap on a faint word brightens it instead of turning the card. Back: the sentence with every reading (`forceMode: 'pinyin'`), the English line, play (P, sentence audio or device voice), the target word's reading and meaning; words open the bubble (no Know / Don't know for the target). Answers: **Didn't get it · Got it** with ①'s next intervals (buttons, swipe ← → ↑, keys ← → ↑ 1 3 4; Space flips; Enter checks, then = Got it). Grades the target's recog card exactly like ① (peek cap applies); logged as `review` with `ex: 'read'` and `data.s` = the sentence id.
- **Which sentences:** the target word is a token of the sentence and every other list word is known (recog card graduated, placement seeds included), at most **one** still learning (learning steps or marked Don't know). 4–20 Han characters (punctuation, digits, Latin don't count), has an English line, no Han text outside the list except common Tatoeba given names (湯姆, 瑪麗, 約翰 …) and 們 / 些; proper nouns are not counted. Any sentence of the pack, not only the word's listed examples.
- **Order:** least recently shown first (never shown first, from `data.s` of every read event, so devices agree), then fewer learning words, the word's own listed examples, length near 9 characters.
- **Coverage (real pack 2026.12.18-10, 18,924 sentences, 16,043 pass the length/English/list filter):** with Novice 1 + Novice 2 + the first half of Level 1 known (566 words) and the next 50 learning: **2,045** readable sentences; 551 of the 566 words have at least one (514 have ≥ 3; median 7 per word); median length 7 Han characters (p10 5, p90 8). With nothing learning: 1,872. Novice 1–2 only (393 words): 1,311. Counting them costs ≈ 6–8 ms after each answer (cached until the next event).
- **Read sentences deck** (`Deck { kind: 'read' }`, `#/cards?deck=read`, `DeckOverview.read: ReadDeckStats` with `sentences`): due recog cards (S ≥ 3 d, Review, verified, with a readable sentence) first, graded, most urgent first; then the session fills up (20 cards, "Keep going · 5 more") with **extra reading** of known words, least recently read first: `practice: true` cards, logged as `practice` events (§2) that change no schedule. Every card of the deck is a read card; a word with no readable sentence is skipped. No intros.

**Fun layer** (UI, numbers from the engine):
- Combo: correct answers in a row (chip "🔥 n" in the top bar; resets on a wrong answer); `SessionSummary.bestCombo`.
- XP (derived from the log, so devices agree): 10 per correct answer, +5 when the combo is ≥ 5, 15 per new word learned, 2 per wrong answer (effort counts). `engine.fun()` → xpToday, xpTotal, streakDays, bestComboToday.
- ⑧ Match-pairs bonus round every ~10 cards (`engine.matchRound(5)`, from words just answered; 30 s timer; no grading, small XP: 5 per pair).
- ⑨ Session end: confetti (respect reduced motion), daily ring (minutesDone / dailyMinutes), right %, best combo, XP, words faded ("no pinyin needed now"), "Keep going · 5 more".
- Motion: 3D flip (180–250 ms), swipe with tilt and a green/red edge glow, soft success tick; all off with reduced motion. Keyboard on Mac: Space flips, ← Forgot, → Got it, ↑ too easy, 1–4 pick, Enter confirms.

## 11. Home, the Cards tab and background themes (Alex's request 2026-12-19)

Alex: no side panel for cards; Cards gets its own tab; Home should feel like a home (Duolingo / Anki); less dead space on a big Mac screen; try backgrounds other than white; cards are the center of the app.

**Navigation.** Mac sidebar: Home · Cards · Practice · Talk · Progress · Level · Search ⌘K · Settings. Phone tabs (5): Home · Cards · Practice · Talk · Level. On the phone, Progress opens from Home's "Your words" card and from the Level page. Routes: Home stays `#/today` (label "Home"); the Cards tab is `#/decks`; a Cards session stays `#/cards?deck=…`. The ≥ 1180 px side panel on Today is gone: every session runs in the main area.

**Home** (`#/today`): today first, at a glance.
- Header: date, greeting (zh, with the name), streak chip 🔥 n and XP chip; avatar → Settings on the phone.
- Hero "Today's cards": big total (due + new), "n reviews · m new", ≈ minutes, a stack of 3 cards showing `decks().today.next` hanzi, and the main button: Start cards / Continue cards / when all caught up "Keep going" (the current level's deck). It is the biggest thing on the screen.
- Daily goal: ring of minutes done / dailyMinutes, XP today, week dots (M–S).
- Your decks (Anki-style): rows Due today · My red words · the current level · the next level, each with New / Learning / Due counts (blue-ish accent / amber / green) and a thin known-of-total bar; "All decks" → `#/decks`.
- Your words: Known (green) · Learning (amber) · Don't know (red) · New left in the current level; tap → Progress.
- Level: CEFR per skill tiles, or "Find my level" while there's no test.
- More practice: Speaking · Listening · Fill in · Talk (greyed with the reason when unavailable).
- Mac ≥ 1100 px: two columns (hero + decks left; goal, words, level right), max-width about 1120 px. Phone: one column, hero first.
- The current level = the lowest level with fresh words whose known share is under 90 %, else the next level after the last mostly known one.

**Cards tab** (`#/decks`): the deck library (Anki home).
- Hero: today's mixed deck (same component as Home).
- Decks table: Due today · My red words · ⑫ Read sentences ("~N sentences you can read · n due"; phone "Reading · ~N to read"; no known bar), then the seven TOCFL levels (name, CEFR hint: Novice 1–2 Pre-A1, Level 1 A1, 2 A2, 3 B1, 4 B2, 5 C1), each row: known/learning/total bar, New · Learning · Due counts. Click → that deck's session.
- Topics: tiles with zh + English name, words, known bar (12 topics).
- New words per day stepper (Settings.newPerDay) at the bottom.

**Engine** (`engine.decks()`, sync): `DeckOverview { today, red, levels[0..6], topics[] }` of `DeckStats { words, fresh, learning, known, due, next: string[≤3] }`. today.due = the plan's review count, today.fresh = new words left today. Topics carry an English name.

**Themes** (`Settings.theme`, device-local, default `paper`): `paper` warm off-white canvas, `mist` cool indigo-grey canvas, `white` (the v2 look), `night` dark, `auto` (paper by day, night when the system is dark). Applied as `data-theme` on `<html>` (set before first paint from a localStorage copy to avoid a flash). Surfaces (cards, options, rows in boxes) are `--card` on the `--bg` canvas, so a tinted canvas gives the screen structure. Still no gradients; tone colors unchanged (night uses lighter variants for contrast).

Tokens every screen uses (no raw hex outside the theme blocks): `--bg` canvas · `--card` raised surface · `--soft` filled control on a card · `--line` hairline · `--ink` `--ink2` `--ink3` text · `--accent` `--accent-soft` `--on-accent` · `--good` `--good-soft` · `--bad` `--bad-soft` · `--warn` `--warn-soft` (amber, "learning") · `--track` progress track · `--t1`…`--t5` tones · `--shadow` (none in light themes except the flashcard stack; a soft one allowed only on the flashcard).

**Big screens.** ≥ 1280 px: a little larger type and controls (about +6 %), wider pages (regular pages ~880 px; Home and Cards ~1120 px). Never zoom the whole page (the word bubble measures positions).

**Cards session on a Mac**: the card is a real card object (white `--card` on the canvas with a 2-card stack peeking below it), larger hanzi, keyboard hints under the card, same width cap so it never stretches.

### 11.1 My words (`#/words`, v0.8)
Every started word as a small card in a grid: Cards tab box "My words" (a row of tiny cards, counts, See all) → `#/words?f=known|learning|red|started&s=level|strong|due` (screens/words.tsx, words.css). 4 tiles across on a phone, 6 on a mid-size window, 8 from 1100 px; level headings in Level order. Tile = the word + strength bars (3 green = pinyin faded, 2 = familiar, 1 = getting there; one amber = learning; red dot/outline = marked Don't know). Known = recog graduated; learning = any card in learning steps; words without a meaning left out (same rules as the deck counts). Tap → the tile flies into a big centred card (word, pinyin + play, meanings, memory line, one example, characters, level, n / total, Open word); swipe ←/→ or arrows move; ×, backdrop, Esc or swipe down shrinks it back into its tile. The grid holds still while a card is open. Reduced motion: fade.
The big card flips the word's mark (v0.8.2): a red word shows **Mark as known**; any other word shows **Mark as don't know** (§8 rules: due now, next grade capped at Hard, red). The grid updates when the card closes.

## 12. Accounts (username + password), daily card goal (Alex's request 2026-12-19)

Alex: "use user and pass, not the access code"; save users in our database and be able to delete them; anyone can sign up (his choice); accounts live in the Upstash Redis we already have (his choice, over Supabase). Also: the daily goal is a number of cards, not minutes (minutes still shown); mouse-wheel scrolling fixed (styles: body must not be a scroll container).

**Server storage** (Upstash, prefix `dd:`):

| Key | Value |
|---|---|
| `user:<username>` | JSON `{ id, username, salt, hash, created, admin, ai, lastSeen, status }` (§13 `status`: missing = active); hash = scrypt(password, 16-byte salt, N 16384, r 8, p 1, 32 bytes), base64url |
| `userid:<id>` | username (lookup by id) |
| `users` | SET of usernames (admin list) |
| `admin` | id of the admin account (set once, `SET NX`) |
| `sess:<sha256(token)>` | JSON `{ uid, created }`, TTL 180 days, renewed on use (`GETEX … EX`) |
| `usess:<id>` | SET of that user's session hashes (to end all sessions) |
| `log:u:<id>`, `ids:u:<id>`, `epoch:u:<id>` | the user's sync log (same format as before; the old shared log was `log:events`) |
| `signup-mode`, `push:<adminId>` | §13 |

Ids: 12 random bytes base64url. Tokens: 32 random bytes base64url, stored only hashed. Usernames: lowercase, `^[a-z0-9_.-]{3,24}$` (input trimmed and lowercased). Passwords: 8–128 characters. Constant-time compares; a login for an unknown username still runs scrypt (no timing hint).

**Endpoints** (Vercel Hobby allows 12 functions; we use 6):
- `POST /api/auth` `AuthRequest` → `AuthResponse`:
  - `signup`: follows the sign-up mode (§13: new accounts are `pending` unless the mode is `open`; `closed` → 403). 409 `conflict` if taken. With `legacyCode` equal to env `ACCESS_CODE` and no admin yet (`SET NX admin`): the account becomes admin (ai true) and the old shared log is renamed into it (`log:events` → `log:u:<id>`, same for `ids:` and `epoch:`, so cursors stay valid); `migrated` = its length. A wrong or late legacy code is ignored (normal account).
  - `login`: 401 `unauthorized` "Wrong username or password" (same message for both).
  - `me`, `logout` (deletes this session), `password` (checks the old one; ends the user's other sessions), `delete-me` (checks the password; deletes everything like the admin delete; the admin can't delete itself: 403).
- `POST /api/admin` `AdminRequest` → `AdminResponse`, admin only (403 otherwise): `list` (all users, newest first, with `events` = log length and §13 `status`), `delete` (record, id map, set member, every session, the three log keys; never the admin itself), `set-ai` (§13: 400 for a pending account), `reset-password` (ends that user's sessions); §13 adds `approve`, `set-signup-mode`, `push-subscribe`, `push-unsubscribe`, `push-test`.
- `/api/status`, `/api/sync`, `/api/speech`, `/api/talk` now take `Authorization: Bearer <token>` (401 without a valid session) and use that user. Sync reads and writes `u:<id>`. Speech and Talk also need `account.ai` (403 `forbidden` "Talk and Speaking are off for this account"); the AI budget and speech limits stay global. Status returns the fresh `account` (§13 with `status`; for the admin also `admin`). §13 Sync answers 403 `pending` for an account waiting for approval. `lastSeen` is updated at most once an hour per user.

**Limits** (lowered in §13): sign-up 3 per IP per hour and 10 per day overall; at most 25 accounts, pending ones included (429 "Sign-ups are closed for now"); login 20 per IP per 15 min and 10 failed per username per 15 min (429); sync per user (the old global limits become per user, plus a generous global cap); a user's log is capped at 300,000 events (`rejected` reason "log full"). IP = first `x-forwarded-for` entry, else `x-real-ip`.

**Client**:
- `Settings.token` + `Settings.account` replace the access code; `isSignedIn` = onboarded and (token or offline mode). The sync client and the status/speech/talk calls send the bearer token; a 401 signs the device out of the server (token cleared, local data kept) and the sign-in screen opens with "Your session ended, log in again".
- Sign-in screen: "Log in" and "Create account" (username, password with show/hide, `autocomplete` username / current-password / new-password); "Continue offline" when the server can't be reached. A device that still has the old access code shows "Create your account: your progress comes with you" and sends it as `legacyCode` on signup.
- `engine.signIn`: this device's data is kept when its owner is this account, or 'offline', or 'legacy' (old access-code data) and the account is admin; otherwise it is wiped first (it belongs to someone else, and the server has their copy). The owner is a meta value: the user id, 'offline', or 'legacy' (set once, on first start after this update, for a device that has an access code).
- `engine.signOut`: sync (2 s max), then wipe events, cards, word marks and settings except theme; back to the sign-in screen.
- Settings → Account: "Signed in as alex · Admin", Change password, Sign out (confirm: "Your progress stays in your account; this device's copy is removed"), Delete my account (not for the admin; asks for the password). Admin only: "Users" → `#/admin` (§13 with the pending count), and the §13 Sign-ups group.
- `#/admin` (not in the nav): users newest first with created, last seen, events, Admin / Talk & Speaking chips; per user: "Allow Talk & Speaking" switch, Reset password, Delete (confirm by typing the username). The admin row has no delete. §13: people waiting for approval come first with Approve / Reject.
- Accounts without `ai`: Talk and Speaking show "Ask the admin to turn on Talk & Speaking for your account" instead of the key message.

**Daily goal in cards**: `Settings.dailyCards` (default 50; choices 20, 30, 50, 75, 100, 150) replaces "Daily time" in Settings (dailyMinutes stays for the plan, not shown). `fun().cardsToday` = answers today, `fun().minutesToday`. Home's goal ring and the session-end ring show cards (n of goal); minutes appear as text ("8 min today").

## 13. Sign-up approval and notifications (Alex's request 2026-12-19)

Alex: anyone could sign up and sync into his database at once; he wants new sign-ups to wait for his approval, and a push notification on his iPhone when someone signs up.

**Account status.** `UserRecord.status` / `Account.status`: `'active' | 'pending'`. A record without the field is active (every account made before §13). The legacy admin claim is always active. A pending account never has Talk & Speaking (`toAccount` gives `ai: false`; `set-ai` answers 400 "Approve the account first.").

**Sign-up mode**, Redis `dd:signup-mode` (plain `SET`; missing or unknown = `approval`):

| Mode | Sign-up |
|---|---|
| `approval` (default) | the account is created `pending` |
| `open` | the account is created `active` |
| `closed` | 403 `forbidden` "Sign-ups are closed right now", checked before validation and the rate limits (nothing is counted). The legacy admin claim still works while nobody is admin (it passes `maxUsers 0`, so a late claim comes back `full` → the same 403). |

Limits are lower: 3 sign-ups per IP per hour, 10 per day overall, at most 25 accounts (pending ones count).

**A pending account** can sign up, log in and get a session. `/api/status` returns its account with `status: 'pending'`. `/api/sync` answers 403 with the error code **`pending`** right after the session check, before reading the body or writing anything (no rate-limit counter, no epoch, no log). Talk and Speaking stay refused (no `ai`).

**Client.**
- Sync client: a 403 `pending` is not a failure: the events stay pending on the device, nothing is wiped, the token stays, `SyncResult.error = 'pending'`, and automatic syncs wait `PENDING_RETRY_MS` (5 min, the normal cadence) instead of a growing backoff. Any other 403 is a plain server failure.
- The engine keeps `account.status`. When a status refresh (or the UI's `setSettings`) turns the same account from pending to active, it resets the backoff and syncs: everything practised while pending goes up. A sync that succeeds while the device still thinks it is pending refreshes the status.
- Sign-in: after a pending sign-up the screen says "Account created · <username> is waiting for approval. You can start now: your practice is saved on this device and uploads once you're approved." with **Start practising** (only then `engine.signIn`). A pending login goes straight in.
- Home and Settings → Account show the note "**Waiting for approval** — your practice is saved on this device and uploads once you're approved." (`screens/pending.tsx`). Settings → Sync says "Uploads once you're approved".

**Admin.**
- `POST /api/admin`: `approve {userId}` (status → active with the usual compare-and-set; 400 for an unknown id), Reject = `delete`; `list` items carry `status`; `set-signup-mode {mode}` → `{ ok, signupMode }`.
- `/api/status` for the admin adds `admin: { pendingCount, signupMode, push: { publicKey, devices } }` (`AdminStatus`; left out if the store read fails).
- `#/admin`: "Waiting for approval" list first (newest first) with **Approve** and **Reject** (a confirm: "Their account is deleted. Anything they practised stays only on their own device."), then "Accounts". The summary adds "· n waiting".
- Settings (admin only): the Users row shows the pending count as a badge ("2 waiting for approval"). A **Sign-ups** group: "New accounts" Open / Needs approval / Closed, and "Notify me about new sign-ups".

**Web push** (`api/_push.ts`, the `web-push` package, loaded only when something is sent):
- Env `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (P-256, base64url; 65-byte public point, 32-byte private key), `VAPID_SUBJECT` (default `https://diandian-zh.vercel.app`). Missing or malformed keys = push is off: nothing is sent, status reports `publicKey: null`, Settings says "Needs the VAPID keys on the server". No keys live in the repo; tests use fakes and a mocked `web-push`.
- No new endpoint files (Hobby function limit): `/api/admin` actions `push-subscribe {subscription}` (503 without keys; 400 unless an https endpoint on a named host ≤ 1 KB with a 65-byte p256dh and 16-byte auth) → `{ ok, devices }`; `push-unsubscribe {endpoint}` → `{ ok, devices }`; `push-test` → `{ ok, sent, devices }`.
- Storage `dd:push:<adminId>`: JSON list of `{ endpoint, keys, added }`, at most 5 devices (the oldest is dropped), one entry per endpoint, changed with compare-and-set (`SET NX` for the first). A device the push service answers 404/410 for is dropped.
- On every sign-up except the admin claim: title "點點 · New sign-up", body "<username> wants to join. Tap to review." (pending) or "<username> joined. Tap to see." (open), `url: '#/admin'`, TTL 1 day, `aes128gcm`. Raced against 2.5 s; errors swallowed; it never slows or fails the sign-up. Test message: "點點 · Test" / "Notifications work on this device." → `#/settings`.
- Service worker: `web/public/push-sw.js`, loaded with workbox `importScripts` (vite.config.ts): `push` → `showNotification` with the app icon; `notificationclick` → focus an open window and post `{ type: 'diandian:open', url }` (the app switches to that route, `ui/push.ts`), else `openWindow`.
- Settings: the switch asks for permission from the tap itself (before any await), subscribes with the VAPID public key and sends it to the server; when on: "Send a test notification"; turning it off unsubscribes this device. iPhone Safari without `PushManager` → the hint "On iPhone this works in the Home Screen app (iOS 16.4 or later): Share → Add to Home Screen, then open 點點 from there." (no switch); a Home Screen app on older iOS → "Needs iOS 16.4 or later."; blocked permission → how to allow it. All browser calls go through `pushDriver` (`ui/push.ts`) so tests and the dev mock can fake them.

**Store:** `Store.set(key, value, { nx? })` (plain `SET` / `SET NX`, no Lua). MemoryStore matches it; `review/redis-diff.test.ts` covers it.

## 14. Own keys (BYOK) (Alex's request 2026-12-20)

Alex: any signed-in, approved user can paste their own keys so Talk and Speaking work for them at their own cost, with no coding, and never cost the owner anything.

**Who pays and who may.** With an own key the learner pays Azure / Anthropic directly. It needs a session of an **active** account (pending → 403 `pending` "Your account is waiting for approval. Your own keys work once the admin approves it."), but **not** `account.ai`, and it works when `AI_ENABLED=false` or the app's keys aren't set. Env `OWN_KEYS_ENABLED` (unset = on; `false` → 503 `not-configured` "Own keys are turned off on this server.") turns it off without touching the app's keys; `/api/status` reports it as `configured.ownKeys`.

**Privacy.** Keys live only on the device: localStorage `diandian.mykeys` = `{ owner: <account id>, speech?: { key, region, saved, checked? }, anthropic?: { key, saved, checked? } }` (`ui/my-keys.ts`). Never in the synced settings, the answer log, IndexedDB or the server. They belong to the account that saved them (another account never sees or sends them); **signing out removes them**, and so does another account signing in on the device. They travel only with Talk / Speaking requests, over HTTPS, as headers (never in the URL, so not in request logs): `X-User-Speech-Key` + `X-User-Speech-Region` (speech, also the Talk mic), `X-User-Anthropic-Key` (talk). The server uses a key for that one request and drops it: never stored, logged or returned; upstream error text is scrubbed (`scrub` in `api/_keyshape.ts`) and our messages never contain it.

**Shapes** (`api/_keyshape.ts`, shared by the server and the app; anything else → 400 `bad-request`, never echoing the value; a header over 300 characters → 400): Azure key `^[A-Za-z0-9]{32,100}$` (32 hex on older resources, 84 characters on newer ones); region `^[a-z]{4,24}[0-9]?$` (input trimmed, lowercased, spaces removed: "East Asia" → `eastasia`; it becomes part of the host name, so nothing else); speech headers come as a pair (one alone → 400); Anthropic key `^sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,250}$` (Admin keys refused).

**Server** (no new endpoint files; the own-key path branches right after the session check, so without a key nothing changes):
- `/api/talk` + `X-User-Anthropic-Key`: the Anthropic Messages API directly (`@anthropic-ai/sdk`, `api.anthropic.com`, explicit `apiKey`/`baseURL`, `logLevel: 'off'`, SDK retries off: no credential or base URL is read from the server's env), model **Claude Haiku 5.5** (`claude-haiku-5-5`), thinking off, the same prompts, the same two calls (reply `max_tokens` 300 + correction 200, one retry each on 429/5xx/timeout) and the same per-chat counter (40). Instead of the app's global 10/min + 200/day: **per user 10/min, 200/day** (`talk:own:min:<uid>:<bucket>`, `talk:own:day:<uid>:<day>`). Never touches `ai:spent:*` or `talk:min/day:*`. A request that ends without a reply gives its counters back. Response: `budget: null`, `ownKey: true`, `usage.costUsd` at list price (no Azure 1.1×).
- `/api/speech` + speech headers: Azure short-audio REST in the learner's region with the learner's key, same 15 s / WAV / mode / ref checks. Instead of the app's limits and audio minutes: **per user 20 calls/min, 300/day**, every attempt counts (`rl:speech-own:u:<uid>:…`). Never touches `rl:speech:*` or `speech:sec:*`.
- `?mode=test` (Settings → Test), no body: Anthropic → a free model lookup (`GET /v1/models/claude-haiku-5-5`, no tokens); Azure → a free token request (`POST https://<region>.api.cognitive.microsoft.com/sts/v1.0/issueToken`, the token is thrown away). → `KeyTestResponse { ok, service: 'speech' | 'anthropic', detail: region | model }`. **5 tests/min, 30/day per user** (`rl:key-test:u:<uid>:…`).
- Upstream failures → our own words: a refused key (Anthropic 400/401/402/403/404, Azure 401/403) → **400 `key-rejected`** (new code; not 401, which would end the app session), Anthropic's own message passed on scrubbed (e.g. "credit balance is too low"); 429 / 5xx / network → 502 `upstream` ("Anthropic is rate-limiting your key…", "Couldn’t reach Azure Speech in “x”. Check the region."). Check order: session 401 → key shapes 400 → pending 403 → body 413 → `OWN_KEYS_ENABLED` 503 → 400s → per-user limits 429 → work.

**Client.**
- Settings → **My keys** (`screens/my-keys.tsx`, after the AI group): a short explanation (your cost, on this device only, removed on sign-out); per service a card with a "Your key" / "Not set" chip. Not set: masked input(s) with show/hide (`autocomplete=off`), Region with suggestions, Save (checks the shape first), and where to get a key: the Azure portal (create a Speech resource, F0 is enough; Keys and Endpoint → KEY 1 + Location/Region) / the Claude Console (console.anthropic.com → API keys, add credit under Billing; ≈ $0.0002 per message). Saved: the masked key (`sk-ant-…a1b2`, `••••3f9a`) and region, a status line ("Saved on this device only · tap Test to check it" / "Checking…" / "✓ Works · saved on this device only" / "✗ <reason>" / "Worked when checked 3 min ago"), Test and Remove. Pending: "They work once the admin approves your account." Signed out: "Log in to use your own keys…".
- `ui/api.ts`: `talk(req, token, own?)`, `scoreSpeech(wav, ref, token, own?)`, `transcribe(wav, token, own?)`, `testSpeechKey`, `testAnthropicKey`; no other call ever carries a key header.
- Talk shows which key is used: a "Your key" / "App's key" chip on the scenario list (with "Claude Haiku 5.5 with your Anthropic key · you pay Anthropic directly") and next to the chat title. With an own key the admin's switch, the app's key and its budget don't block Talk; errors show the server's words (+ "Settings → My keys" for `key-rejected`). When only the app's key is the obstacle (off for the account, not set up, budget used up) the list adds "Or use your own Anthropic key: Settings → My keys". The mic uses the own Azure key when there is one.
- Speaking: with an own Azure key scoring works without `ai`; the hint says "Up to 15 seconds · scored with your Azure key" (or "· the app's key").
- Not yet: the Level test's speaking items and the Today plan's Talk step still follow the app's key (`engine/session.ts`, `engine` placement).
- Dev mock: a key containing "bad", or the region `westus`, fails the Test; any other well-formed key works (nothing leaves the page).

