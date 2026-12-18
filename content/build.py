#!/usr/bin/env python3
"""點點 Diǎndiǎn · content pack builder.

    uv run build.py              # full build (words, sentences, chars, audio, report)
    uv run build.py --no-audio   # skip audio generation (keeps flags for files that already exist)

Reads the read-only originals (TOCFL 2.0 xlsx, CCCC xls) and the downloads in `sources/`
(treated as untrusted data: parsed, never executed), writes the pack to
`../web/public/content/` and `report.md`. Idempotent: same inputs → same files, same version.
Rules: ../CONTRACTS.md §1 and ../App Design/architecture/architecture.md §e.
"""
from __future__ import annotations

import argparse
import bz2
import collections
import datetime as dt
import gzip
import hashlib
import json
import lzma
import os
import re
import shutil
import subprocess
import sys
import unicodedata
import wave
import zipfile
from array import array
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP = ROOT.parent
OUT = APP / 'web' / 'public' / 'content'
SRC = ROOT / 'sources'
TOCFL_XLSX = APP.parent / '華語八千詞(內含注音字型檔)' / '華語八千詞表20240923.xlsx'
CCCC_XLS = APP.parent / 'Chinese with English definition.xls'
IDS_TSV = ROOT / 'ids.tsv'
MANUAL_TSV = ROOT / 'manual.tsv'
AUDIO_TSV = ROOT / 'audio.tsv'
REPORT = ROOT / 'report.md'

SOURCES = {
    'cedict': ('cedict_1_0_ts_utf-8_mdbg.txt.gz', 'https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.txt.gz'),
    'tatoeba_cmn': ('cmn_sentences.tsv.bz2', 'https://downloads.tatoeba.org/exports/per_language/cmn/cmn_sentences.tsv.bz2'),
    'tatoeba_eng': ('eng_sentences.tsv.bz2', 'https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2'),
    'tatoeba_links': ('cmn-eng_links.tsv.bz2', 'https://downloads.tatoeba.org/exports/per_language/cmn/cmn-eng_links.tsv.bz2'),
    'moedict': ('dict-revised.json.xz', 'https://raw.githubusercontent.com/g0v/moedict-data/main/dict-revised.json.xz'),
    'mmah': ('dictionary.txt', 'https://raw.githubusercontent.com/skishore/makemeahanzi/master/dictionary.txt'),
    'unihan': ('Unihan.zip', 'https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip'),
}

LEVEL_NAMES = ['Novice 1', 'Novice 2', 'Level 1', 'Level 2', 'Level 3', 'Level 4', 'Level 5']
LEVEL_NAMES_ZH = ['準備級一級', '準備級二級', '入門級', '基礎級', '進階級', '高階級', '流利級']
AUDIO_MAX_LEVEL = 3          # Wave 1: audio for Novice 1 – Level 2 words and their listed sentences
MAX_SENTENCES_PER_WORD = 5
TARGET_SENTENCES = 2         # for levels 0–3
LEVEL_NONLIST = 6            # level given to Han tokens that are not list words (and not names)
SINGLE_CHAR_HOMOPHONE_AUDIO = True   # single-char polyphones: synthesize a monophonic homophone (see report)

# ───────────────────────────── text helpers ─────────────────────────────

HAN_RE = re.compile(r'[㐀-䶿一-鿿豈-﫿\U00020000-\U0003134f]')


def is_han(c: str) -> bool:
    return bool(HAN_RE.match(c))


def clean(s) -> str:
    if s is None:
        return ''
    s = unicodedata.normalize('NFC', str(s))
    for bad in ('\u200b', '\uf8f8', '\ufeff', '\u00a0'):
        s = s.replace(bad, '' if bad != '\u00a0' else ' ')
    s = s.replace('\u0251', 'a').replace('（', '(').replace('）', ')').replace('／', '/')
    if '\u0306' in unicodedata.normalize('NFD', s):  # breve vowels (ă ĕ ĭ ŏ ŭ) → caron (ǎ ě ǐ ǒ ǔ)
        s = unicodedata.normalize('NFC', unicodedata.normalize('NFD', s).replace('\u0306', '\u030c'))
    return s.strip()


# ───────────────────────────── pinyin ─────────────────────────────

SYLLABLES = set('''
a ai an ang ao ba bai ban bang bao bei ben beng bi bian biao bie bin bing bo bu ca cai can cang cao ce cen ceng
cha chai chan chang chao che chen cheng chi chong chou chu chua chuai chuan chuang chui chun chuo ci cong cou cu
cuan cui cun cuo da dai dan dang dao de dei den deng di dia dian diao die ding diu dong dou du duan dui dun duo
e ei en eng er fa fan fang fei fen feng fo fou fu ga gai gan gang gao ge gei gen geng gong gou gu gua guai guan
guang gui gun guo ha hai han hang hao he hei hen heng hong hou hu hua huai huan huang hui hun huo ji jia jian
jiang jiao jie jin jing jiong jiu ju juan jue jun ka kai kan kang kao ke kei ken keng kong kou ku kua kuai kuan
kuang kui kun kuo la lai lan lang lao le lei leng li lia lian liang liao lie lin ling liu lo long lou lu luan
lun luo lü lüe ma mai man mang mao me mei men meng mi mian miao mie min ming miu mo mou mu na nai nan nang nao
ne nei nen neng ni nian niang niao nie nin ning niu nong nou nu nuan nuo nü nüe o ou pa pai pan pang pao pei
pen peng pi pian piao pie pin ping po pou pu qi qia qian qiang qiao qie qin qing qiong qiu qu quan que qun ran
rang rao re ren reng ri rong rou ru rua ruan rui run ruo sa sai san sang sao se sen seng sha shai shan shang
shao she shei shen sheng shi shou shu shua shuai shuan shuang shui shun shuo si song sou su suan sui sun suo
ta tai tan tang tao te tei teng ti tian tiao tie ting tong tou tu tuan tui tun tuo wa wai wan wang wei wen weng
wo wu xi xia xian xiang xiao xie xin xing xiong xiu xu xuan xue xun ya yai yan yang yao ye yi yin ying yo yong
you yu yuan yue yun za zai zan zang zao ze zei zen zeng zha zhai zhan zhang zhao zhe zhei zhen zheng zhi zhong
zhou zhu zhua zhuai zhuan zhuang zhui zhun zhuo zi zong zou zu zuan zui zun zuo ê m n ng hm hng
'''.split())

TONE_OF_MARK = {'\u0304': 1, '\u0301': 2, '\u030c': 3, '\u0300': 4, '\u0306': 3}  # breve (ă) → 3rd tone
MARK_OF_TONE = {1: '\u0304', 2: '\u0301', 3: '\u030c', 4: '\u0300'}


def split_tone(s: str) -> tuple[str, int]:
    """'hǎo' → ('hao', 3); 'lǜ' → ('lü', 4); unmarked → tone 5. Raises on two marks."""
    tone, out = 5, []
    for ch in unicodedata.normalize('NFD', s):
        if ch in TONE_OF_MARK:
            if tone != 5:
                raise ValueError(f'two tone marks in {s!r}')
            tone = TONE_OF_MARK[ch]
        else:
            out.append(ch)
    return unicodedata.normalize('NFC', ''.join(out)), tone


def mark(base: str, tone: int) -> str:
    """('hao', 3) → 'hǎo'. Standard placement: a/e first, then o in 'ou', else the last vowel."""
    if tone not in MARK_OF_TONE or base in ('', 'r'):
        return base
    low = base.lower()
    if 'a' in low:
        i = low.index('a')
    elif 'e' in low:
        i = low.index('e')
    elif 'ê' in low:
        i = low.index('ê')
    elif 'ou' in low:
        i = low.index('o')
    else:
        idx = [low.rfind(v) for v in 'iouü']
        i = max(idx)
        if i < 0:  # m, n, ng, hm, hng
            i = max(low.rfind('n'), low.rfind('m'))
            if low.startswith('ng') or low == 'hng':
                i = low.index('n')
    nfd = unicodedata.normalize('NFD', base[: i + 1]) + MARK_OF_TONE[tone]
    return unicodedata.normalize('NFC', nfd + base[i + 1:])


def num(base: str, tone: int) -> str:
    """('lü', 4) → 'lv4'; erhua ('r', 5) → 'r'; non-Han → the text itself."""
    if base == 'r':
        return 'r'
    return base.lower().replace('ü', 'v') + str(tone) if tone else base


def from_num(s: str) -> tuple[str, int]:
    """'lv4' → ('lü', 4); 'r' → ('r', 5)."""
    if s == 'r':
        return 'r', 5
    m = re.fullmatch(r'([a-zü:]+)([1-5])', s.lower().replace('u:', 'ü').replace('v', 'ü'))
    if not m:
        raise ValueError(s)
    return m.group(1), int(m.group(2))


def valid_piece(piece: str) -> tuple[str, int, bool] | None:
    """A pinyin piece (one syllable, maybe + erhua r) → (base, tone, erhua) or None.
    A tone mark on the wrong vowel (TOCFL 'piàolìang') is accepted; syllabify() prefers correct placement."""
    try:
        base, tone = split_tone(piece)
    except ValueError:
        return None
    low = base.lower()
    if low in SYLLABLES:
        return base, tone, False
    if low.endswith('r') and low[:-1] in SYLLABLES and low[:-1] not in ('e', 'er'):
        return base[:-1], tone, True
    return None


def syllabify(p: str, n: int, hanzi: str = '') -> list[tuple[str, int, bool]] | None:
    """Split a run of pinyin (no spaces) into exactly n pieces.
    Preference: characters' known readings (MOE/CEDICT), no vowel-initial syllable inside the word
    (pinyin would need an apostrophe), correctly placed tone marks, fewer neutral tones."""
    p = p.replace('’', "'").replace('-', '').replace(' ', '').strip("'")  # an apostrophe is a syllable boundary
    L = len(p)
    best: list | None = None
    best_key = None
    memo: dict[tuple[int, int], list] = {}

    def go(i: int, k: int) -> list:
        if (i, k) in memo:
            return memo[(i, k)]
        res = []
        if i < L and p[i] == "'":
            res = go(i + 1, k)
        elif i == L:
            res = [[]] if k == 0 else []
        elif k > 0:
            for j in range(min(L, i + 7), i, -1):
                v = valid_piece(p[i:j])
                if v:
                    for rest in go(j, k - 1):
                        res.append([v] + rest)
                        if len(res) > 8:
                            break
        memo[(i, k)] = res
        return res

    for sol in go(0, n):
        joined = ''.join(mark(b, t) + ('r' if e else '') for b, t, e in sol)
        fit = 0
        if hanzi:
            chars = list(hanzi)
            k = 0
            for b, t, e in sol:
                if k < len(chars) and b.lower() in Ctx.char_bases.get(chars[k], ()):
                    fit += 1
                k += 2 if e else 1
        vowel_inside = sum(1 for b, t, e in sol[1:] if b[:1].lower() in 'aeoê')
        key = (-fit, vowel_inside, joined.lower() != p.replace("'", '').lower(), sum(1 for b, t, e in sol if t == 5),
               sum(1 for b, t, e in sol if e))
        if best is None or key < best_key:
            best, best_key = sol, key
    return best


def align(hanzi: str, pinyin: str) -> list[tuple[str, int]] | None:
    """Align a pinyin run (marks) to the code points of `hanzi`.

    Returns one (base, tone) per code point: Han → syllable; erhua 兒 → ('r', 5);
    non-Han → ('', 0) (Latin letters in the pinyin are consumed when they match).
    """
    p = pinyin.replace(' ', '').replace('’', "'")
    chars = list(hanzi)
    # Latin letters/digits inside the headword: consume them literally from the pinyin.
    segs: list[tuple[str, str]] = []  # ('han', run) or ('lit', run)
    for c in chars:
        kind = 'han' if is_han(c) else 'lit'
        if segs and segs[-1][0] == kind:
            segs[-1] = (kind, segs[-1][1] + c)
        else:
            segs.append((kind, c))
    out: list[tuple[str, int]] = []
    pos = 0
    for si, (kind, run) in enumerate(segs):
        if kind == 'lit':
            if p[pos:pos + len(run)].lower() == run.lower():
                pos += len(run)
            out.extend(('', 0) for _ in run)
            continue
        # pinyin for this Han run extends to the next literal segment (or end)
        end = len(p)
        if si + 1 < len(segs):
            nxt = segs[si + 1][1]
            k = p.lower().find(nxt.lower(), pos)
            end = k if k >= 0 else len(p)
        part = p[pos:end]
        pos = end
        n_er = sum(1 for i, c in enumerate(run) if c == '兒' and i > 0)
        sol = None
        for n_erhua in range(0, n_er + 1):  # try "兒 is a full syllable" first, then erhua
            sol = syllabify(part, len(run) - n_erhua, run)
            if sol and sum(1 for s in sol if s[2]) == n_erhua:
                break
            sol = None
        if sol is None:
            return None
        i = 0
        for base, tone, er in sol:
            if i >= len(run):
                return None
            out.append((base, tone))
            i += 1
            if er:
                if i >= len(run) or run[i] != '兒':
                    return None
                out.append(('r', 5))
                i += 1
        if i != len(run):
            return None
    return out


INITIALS = [('zh', 'ㄓ'), ('ch', 'ㄔ'), ('sh', 'ㄕ'), ('b', 'ㄅ'), ('p', 'ㄆ'), ('m', 'ㄇ'), ('f', 'ㄈ'), ('d', 'ㄉ'),
            ('t', 'ㄊ'), ('n', 'ㄋ'), ('l', 'ㄌ'), ('g', 'ㄍ'), ('k', 'ㄎ'), ('h', 'ㄏ'), ('j', 'ㄐ'), ('q', 'ㄑ'),
            ('x', 'ㄒ'), ('r', 'ㄖ'), ('z', 'ㄗ'), ('c', 'ㄘ'), ('s', 'ㄙ')]
FINALS = {'a': 'ㄚ', 'o': 'ㄛ', 'e': 'ㄜ', 'ê': 'ㄝ', 'ai': 'ㄞ', 'ei': 'ㄟ', 'ao': 'ㄠ', 'ou': 'ㄡ', 'an': 'ㄢ', 'en': 'ㄣ',
          'ang': 'ㄤ', 'eng': 'ㄥ', 'er': 'ㄦ', 'ong': 'ㄨㄥ', 'i': 'ㄧ', 'ia': 'ㄧㄚ', 'io': 'ㄧㄛ', 'ie': 'ㄧㄝ', 'iai': 'ㄧㄞ',
          'iao': 'ㄧㄠ', 'iu': 'ㄧㄡ', 'ian': 'ㄧㄢ', 'in': 'ㄧㄣ', 'iang': 'ㄧㄤ', 'ing': 'ㄧㄥ', 'iong': 'ㄩㄥ', 'u': 'ㄨ',
          'ua': 'ㄨㄚ', 'uo': 'ㄨㄛ', 'uai': 'ㄨㄞ', 'ui': 'ㄨㄟ', 'uan': 'ㄨㄢ', 'un': 'ㄨㄣ', 'uang': 'ㄨㄤ', 'ueng': 'ㄨㄥ',
          'ü': 'ㄩ', 'üe': 'ㄩㄝ', 'üan': 'ㄩㄢ', 'ün': 'ㄩㄣ'}
Y_W = {'yi': 'i', 'ya': 'ia', 'yo': 'io', 'ye': 'ie', 'yai': 'iai', 'yao': 'iao', 'you': 'iu', 'yan': 'ian', 'yin': 'in',
       'yang': 'iang', 'ying': 'ing', 'yong': 'iong', 'yu': 'ü', 'yue': 'üe', 'yuan': 'üan', 'yun': 'ün', 'wu': 'u',
       'wa': 'ua', 'wo': 'uo', 'wai': 'uai', 'wei': 'ui', 'wan': 'uan', 'wen': 'un', 'wang': 'uang', 'weng': 'ueng'}
ZY_TONE = {1: '', 2: 'ˊ', 3: 'ˇ', 4: 'ˋ'}
SPECIAL_ZY = {'m': 'ㄇ', 'n': 'ㄋ', 'ng': 'ㄫ', 'hm': 'ㄏㄇ', 'hng': 'ㄏㄫ', 'r': 'ㄦ'}


def zhuyin(base: str, tone: int) -> str:
    """('hao', 3) → 'ㄏㄠˇ'; neutral tone: '˙' first ('˙ㄗ'); erhua ('r', 5) → '˙ㄦ'; non-Han → ''."""
    if not base:
        return ''
    b = base.lower()
    if b in SPECIAL_ZY:
        body = SPECIAL_ZY[b]
    else:
        if b in Y_W:
            ini, fin = '', Y_W[b]
        else:
            ini = ''
            for pi, zy in INITIALS:
                if b.startswith(pi) and b != pi + 'g' * 0 and len(b) > len(pi):
                    ini = pi
                    break
            fin = b[len(ini):]
        if ini in ('j', 'q', 'x') and fin.startswith('u'):
            fin = 'ü' + fin[1:]
        if ini in ('zh', 'ch', 'sh', 'r', 'z', 'c', 's') and fin == 'i':
            fin = ''
        if ini in ('l', 'n') and fin == 'ue':
            fin = 'üe'
        if fin and fin not in FINALS:
            raise ValueError(f'no zhuyin for {base!r}')
        body = (dict(INITIALS)[ini] if ini else '') + (FINALS[fin] if fin else '')
    if tone == 5:
        return '˙' + body
    return body + ZY_TONE[tone]


def display_pinyin(syls: list[tuple[str, int]], proper: bool) -> str:
    """Join syllables; apostrophe before a/e/o-initial syllables (xī'ān); capitalized for proper nouns."""
    out = ''
    for i, (b, t) in enumerate(syls):
        if not b:
            continue
        s = mark(b, t)
        if out and b != 'r' and b[0].lower() in 'aeoê' and out[-1].isalpha():
            out += "'"
        out += s
    if proper and out:
        out = out[0].upper() + out[1:]
    return out


# ───────────────────────────── sources ─────────────────────────────

def fetch_sources():
    """Download the sources (data only; never executed). File mtime = server Last-Modified."""
    import email.utils
    import urllib.request
    SRC.mkdir(exist_ok=True)
    for k, (fn, url) in SOURCES.items():
        print(f'fetch {url}', flush=True)
        req = urllib.request.Request(url, headers={'User-Agent': 'diandian-content-build'})
        with urllib.request.urlopen(req, timeout=300) as r:
            tmp = SRC / (fn + '.part')
            with open(tmp, 'wb') as f:
                shutil.copyfileobj(r, f)
            lm = r.headers.get('Last-Modified')
        os.replace(tmp, SRC / fn)
        if lm:
            ts = email.utils.parsedate_to_datetime(lm).timestamp()
            os.utime(SRC / fn, (ts, ts))


def src(key: str) -> Path:
    p = SRC / SOURCES[key][0]
    if not p.exists():
        sys.exit(f'missing source {p} — download it from {SOURCES[key][1]}')
    return p


def load_moe():
    """MOE 重編國語辭典 (g0v moedict-data): title → list of readings [(base, tone) per code point], plus def counts."""
    data = json.load(lzma.open(src('moedict')))
    words: dict[str, list[list[tuple[str, int]]]] = {}
    char_defs: dict[str, dict[tuple[str, int], int]] = collections.defaultdict(dict)
    bad = 0
    for e in data:
        title = clean(e.get('title', ''))
        if not title or not all(is_han(c) for c in title) or len(title) > 12:
            continue
        for h in e.get('heteronyms', []):
            py = h.get('pinyin') or ''
            py = re.sub(r'[（(][^）)]*[）)]', ' ', py)
            py = re.sub(r'\s+', ' ', clean(py)).strip()
            if not py or not re.fullmatch(r"[a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜüêńňǹḿ \-']+", py):
                bad += 1
                continue
            pieces = py.split(' ')
            if len(pieces) > len(title):
                bad += 1
                continue
            r = align(title, ''.join(pieces)) if len(pieces) != len(title) else None
            if r is None:
                vs = [valid_piece(x) for x in pieces]
                if len(pieces) == len(title) and all(vs) and not any(v[2] for v in vs):
                    r = [(v[0].lower(), v[1]) for v in vs]
                else:
                    r = align(title, ''.join(pieces))
            if r is None:
                bad += 1
                continue
            r = [(b.lower(), t) for b, t in r]
            words.setdefault(title, [])
            if r not in words[title]:
                words[title].append(r)
            if len(title) == 1:
                char_defs[title][r[0]] = char_defs[title].get(r[0], 0) + len(h.get('definitions', []))
    return words, char_defs, bad


def load_cedict():
    """trad → list of (numbered syllables tuple, glosses, proper, taiwan_pr tuple|None)."""
    out: dict[str, list] = collections.defaultdict(list)
    date = ''
    with gzip.open(src('cedict'), 'rt', encoding='utf-8') as f:
        for line in f:
            if line.startswith('#'):
                m = re.match(r'#! date=(\S+)', line)
                if m:
                    date = m.group(1)
                continue
            m = re.match(r'^(\S+) (\S+) \[([^\]]*)\] /(.*)/\s*$', line)
            if not m:
                continue
            trad, _simp, py, gl = m.groups()
            sy = tuple(s.lower().replace('u:', 'v') for s in py.split())
            proper = py[:1].isupper()
            glosses = gl.split('/')
            tw = None
            mt = re.search(r'Taiwan pr\. \[([^\]]+)\]', gl)
            if mt:
                tw = tuple(s.lower().replace('u:', 'v') for s in mt.group(1).split())
            out[trad].append((sy, glosses, proper, tw))
            Ctx.cedict_simp[_simp].append((trad, sy, glosses, proper, tw))
    return out, date


def load_mmah():
    out = {}
    with open(src('mmah'), encoding='utf-8') as f:
        for line in f:
            try:
                d = json.loads(line)
            except json.JSONDecodeError:
                continue
            c = d.get('character')
            if isinstance(c, str) and len(c) == 1:
                out[c] = d
    return out


def load_unihan_strokes():
    out = {}
    with zipfile.ZipFile(src('unihan')) as z:
        with z.open('Unihan_IRGSources.txt') as f:
            for raw in f:
                line = raw.decode('utf-8')
                if '\tkTotalStrokes\t' not in line:
                    continue
                cp, _, v = line.rstrip('\n').split('\t')
                vals = v.split()
                # "Hans Hant" when they differ; the second value is the Traditional count.
                out[chr(int(cp[2:], 16))] = int(vals[-1])
    return out


# ───────────────────────────── manual fixes ─────────────────────────────

def load_manual():
    """manual.tsv: kind <TAB> key <TAB> value <TAB> note.  Kinds:
    split    raw headword | raw pinyin  →  'form=pinyin;form=pinyin'  (explicit variant expansion)
    reading  raw headword | raw pinyin  →  corrected pinyin (marks)  (TOCFL typo fixes, with reason)
    meaning  hanzi|numbered             →  'gloss; gloss'           (overrides CCCC/CEDICT)
    charread char                       →  numbered reading for Han text outside the list
    """
    m: dict[str, dict[str, tuple[str, str]]] = collections.defaultdict(dict)
    if MANUAL_TSV.exists():
        for ln, line in enumerate(MANUAL_TSV.read_text(encoding='utf-8').splitlines(), 1):
            if not line.strip() or line.startswith('#'):
                continue
            parts = line.split('\t')
            if len(parts) < 3:
                sys.exit(f'manual.tsv:{ln}: need kind, key, value')
            m[parts[0]][parts[1]] = (parts[2], parts[3] if len(parts) > 3 else '')
    return m


# ───────────────────────────── TOCFL list ─────────────────────────────

ZY_HINT = re.compile(r'\(([㄀-ㄯ˙ˊˇˋ]+)\)')
POS_V = {'V', 'Vi', 'Vs', 'Vst', 'Vp', 'Vpt', 'V-sep', 'Vs-attr', 'Vs-pred', 'Vaux', 'Vp-sep', 'Vs-sep'}


@dataclass
class Row:
    level: int
    topic: str | None
    raw_hz: str
    raw_py: str
    pos: list[str]
    order: int
    forms: list[tuple[str, list[tuple[str, int]]]] = field(default_factory=list)  # first = canonical
    proper: bool = False


@dataclass
class Entry:
    hanzi: str
    syls: list[tuple[str, int]]
    forms: dict[str, list[tuple[str, int]]]
    level: int
    pos: list[str]
    topic: str | None
    proper: bool
    order: int
    rows: list[Row]
    id: str = ''
    meanings: list[str] = field(default_factory=list)
    meaning_source: str = 'none'
    sense_note: str | None = None
    mainland: str | None = None
    audio: bool = False
    sentences: list[str] = field(default_factory=list)

    @property
    def numbered(self) -> str:
        return ''.join(num(b, t) if b else c for (b, t), c in zip(self.syls, self.hanzi))

    @property
    def pinyin(self) -> str:
        return display_pinyin(self.syls, self.proper)


def norm_pos(p) -> list[str]:
    if p is None or not str(p).strip():
        return ['Phrase']
    s = re.sub(r'\s*/\s*', '/', str(p).strip())
    out = []
    for x in s.split('/'):
        x = x.strip()
        x = {'conj': 'Conj'}.get(x, x)
        if x and x not in out:
            out.append(x)
    return out


def expand_parens(s: str) -> list[str]:
    """'小孩(子)' → ['小孩', '小孩子'];  'xiǎohái(zi)' likewise. One optional group at most per alternative."""
    m = re.search(r'\(([^()]*)\)', s)
    if not m:
        return [s]
    a = s[:m.start()] + s[m.end():]
    b = s[:m.start()] + m.group(1) + s[m.end():]
    return [x.replace(' ', '') for x in (a, b)]


class Ctx:
    """Shared lookups used by several steps."""
    t2s = None
    s2twp = None
    t2tw = None
    s2t = None
    moe_words: dict = {}
    moe_char_defs: dict = {}
    cedict: dict = {}
    cedict_simp: dict = collections.defaultdict(list)
    list_char_readings: dict[str, collections.Counter] = {}
    char_level: dict[str, int] = {}
    char_bases: dict[str, set[str]] = {}


def char_score(hz: str, syls: list[tuple[str, int]]) -> int:
    s = 0
    for c, (b, t) in zip(hz, syls):
        if b and b != 'r' and b.lower() in Ctx.char_bases.get(c, ()):
            s += 1
    return s


def read_mainland_sheet(wb=None) -> list[tuple[str, list[str], list[str]]]:
    """兩岸常用詞語差異表 → [(Taiwan word, MOE cross-strait terms, HSK terms)]."""
    if wb is None:
        import openpyxl
        wb = openpyxl.load_workbook(TOCFL_XLSX, read_only=True)
    rows: list[tuple[str, list[str], list[str]]] = []
    for r in list(wb['兩岸常用詞語差異表'].iter_rows(values_only=True))[1:]:
        if not r[0] or not r[1] or str(r[0]).strip() == '華測八千詞條':
            continue
        tw = clean(r[0])
        moe_terms = [clean(x) for x in re.split(r'[／/]', clean(r[2] or '')) if clean(x)]
        hsk = [clean(x) for x in re.split(r'[／/]', clean(r[3] or '')) if clean(x)]
        if tw not in [m[0] for m in rows]:
            rows.append((tw, moe_terms, hsk))
    return rows


# Mainland terms Tatoeba uses that the 兩岸 sheet lacks (found by the Wave 1 review). Taiwan: 捷運, 資訊/訊息,
# 冷氣, 品質, 鳳梨, 服務生, 麥克, 公車, 軟體, 硬體, 影片, 網路, 列印, 滑鼠, 便當, 泡麵, 計程車. 火事 is Japanese.
EXTRA_MAINLAND = ['地鐵', '信息', '空調', '質量', '菠蘿', '服務員', '邁克', '火事', '公交車', '公交', '軟件', '硬件',
                  '視頻', '網絡', '打印', '鼠標', '盒飯', '方便麵', '出租車']
# Sentences about real politicians and parties are dropped: a study app shouldn't quiz on politics (Wave 2 review).
POLITICAL = ['川普', '特朗普', '拜登', '習近平', '普丁', '普京', '歐巴馬', '奧巴馬', '希拉蕊', '希拉里', '布希', '布殊',
             '蔡英文', '馬英九', '賴清德', '毛澤東', '蔣介石', '共產黨', '國民黨', '民進黨', '希特勒', '納粹', '金正恩']
# 里 is Taiwan-correct only in these words; anywhere else it is OpenCC leaving the Simplified 里 for 裡.
LI_OK = re.compile('公里|英里|海里|千里|萬里|里程|里長|鄰里|故里|鄉里|華里')


def mainland_terms(rows, list_surfaces: set[str]) -> set[str]:
    """Mainland terms used to reject sentences: multi-character, not themselves TOCFL words/forms."""
    out = set()
    for tw, moe_terms, hsk in rows:
        for t in hsk + moe_terms:
            if t != tw and len(t) >= 2 and t not in list_surfaces:
                out.add(t)
    out |= {t for t in EXTRA_MAINLAND if t not in list_surfaces}
    return out


def parse_tocfl(manual, R):
    import openpyxl
    wb = openpyxl.load_workbook(TOCFL_XLSX, read_only=True)
    rows: list[Row] = []
    order = 0
    for lvl, ws in enumerate(wb.worksheets[:7]):
        it = ws.iter_rows(values_only=True)
        hdr = [clean(h).split('\n')[0] if h else '' for h in next(it)]
        hdr = [h.split('\n')[0].strip() for h in hdr]
        ci = {h: i for i, h in enumerate(hdr)}
        for r in it:
            hz = r[ci['詞彙']] if len(r) > ci['詞彙'] else None
            if hz is None or not str(hz).strip():
                continue
            order += 1
            topic = r[ci['任務領域']] if '任務領域' in ci else None
            rows.append(Row(lvl, clean(topic) or None, str(hz), str(r[ci['漢語拼音']] or ''), norm_pos(r[ci['詞類']]), order))
    R['raw_rows'] = len(rows)
    R['raw_pos'] = len({tuple(x.pos) for x in rows})

    mainland_rows = read_mainland_sheet(wb)

    failures, changes, hints_used = [], [], []
    for row in rows:
        try:
            parse_row(row, manual, changes, hints_used)
        except ValueError as e:
            failures.append((row, str(e)))
    R['parse_failures'] = failures
    R['reading_changes'] = changes
    R['hints'] = hints_used
    return [r for r in rows if r.forms], mainland_rows


def parse_row(row: Row, manual, changes, hints_used):
    hz = clean(row.raw_hz)
    py = clean(row.raw_py)
    key = f'{hz}|{py}'
    if key in manual['reading']:
        new, note = manual['reading'][key]
        if '|' in new:  # "pinyin | POS" (rows whose pinyin and POS were shifted in the source)
            new, pos = (x.strip() for x in new.split('|'))
            row.pos = norm_pos(pos)
        changes.append((hz, py, new, 'manual: ' + note))
        py = new
    row.proper = bool(re.match(r'[A-ZĀÁǍÀĒÉĚÈŌÓǑÒ]', py))
    if key in manual['split']:
        spec, note = manual['split'][key]
        for part in spec.split(';'):
            f, p = part.split('=')
            a = align(f, unicodedata.normalize('NFC', p))
            if a is None:
                raise ValueError(f'manual split {f}={p} does not align')
            row.forms.append((f, [(b.lower(), t) for b, t in a]))
        return
    # 1. zhuyin hints per alternative
    alts = [a.strip() for a in hz.split('/') if a.strip()]
    hints: dict[str, dict[int, str]] = {}
    clean_alts = []
    for a in alts:
        h = {}
        while True:
            m = ZY_HINT.search(a)
            if not m:
                break
            # hint applies to the Han character just before it (paren-optional chars excluded)
            before = re.sub(r'[()]', '', a[:m.start()])
            h[len(before) - 1] = m.group(1)
            a = a[:m.start()] + a[m.end():]
        exp = expand_parens(a)
        for e in exp:
            clean_alts.append(e)
            hints[e] = {k: v for k, v in h.items() if k < len(e)}
    # 2. readings
    readings = []
    for p in py.split('/'):
        p = re.sub(r'\s+', '', p)
        if p:
            readings.extend(expand_parens(p))
    forms: list[tuple[str, list[tuple[str, int]]]] = []
    pending = []
    for ai, a in enumerate(clean_alts):
        cands = []
        for ri, p in enumerate(readings):
            al = align(a, p)
            if al:
                cands.append((-char_score(a, al), 0 if ri == min(ai, len(readings) - 1) else 1, ri, al))
        if cands:
            cands.sort(key=lambda x: x[:3])
            forms.append((a, cands[0][3]))
        else:
            pending.append(a)
    for a in pending:
        got = None
        # substitution variant: single char whose Simplified equals a char of another form (保證/証 → 保証)
        if len(a) == 1:
            for f, al in forms:
                for i, c in enumerate(f):
                    if c != a and len(f) > 1 and Ctx.t2s.convert(c) == Ctx.t2s.convert(a):
                        got = (f[:i] + a + f[i + 1:], al)
                        break
                if got:
                    break
            if got is None:
                # prefix variant: 布/佈置 — the bare char replaces a char of a longer alternative
                for b in clean_alts:
                    for i, c in enumerate(b):
                        if len(b) > 1 and c != a and Ctx.t2s.convert(c) == Ctx.t2s.convert(a):
                            for p in readings:
                                al = align(b, p)
                                if al:
                                    got = (b[:i] + a + b[i + 1:], al)
                                    break
                        if got:
                            break
                    if got:
                        break
        if got is None:
            # substring of an aligned form (漸漸/漸, 訪問/訪, 墳墓/墓)
            for f, al in forms:
                k = f.find(a)
                if k >= 0:
                    got = (a, al[k:k + len(a)])
                    break
        if got is None:
            raise ValueError(f'cannot align {a!r} with {readings}')
        if got[0] not in [f for f, _ in forms]:
            forms.append(got)
    if not forms:
        raise ValueError('no forms')
    # keep the TOCFL order: canonical = first alternative that aligned (or its expansion)
    order_of = {a: i for i, a in enumerate(clean_alts)}
    forms.sort(key=lambda x: order_of.get(x[0], min((order_of.get(b, 99) for b in clean_alts if b and (b in x[0] or x[0] in b)), default=99)))
    # 3. apply zhuyin hints (Taiwan-authoritative neutral tones etc.)
    fixed = []
    for f, al in forms:
        al = [(b.lower(), t) for b, t in al]
        for pos, z in hints.get(f, {}).items():
            if pos < 0 or pos >= len(al):
                continue
            b, t = al[pos]
            zt = 5 if z.startswith('˙') else {'ˊ': 2, 'ˇ': 3, 'ˋ': 4}.get(z[-1], 1)
            zb = z.lstrip('˙').rstrip('ˊˇˋ')
            hints_used.append((f, z, mark(b, t)))
            if zhuyin(b, 1) != zb:
                changes.append((f, mark(b, t), mark(b, t), f'zhuyin hint ({z}) names another syllable; TOCFL pinyin kept'))
                continue
            if zt != t:
                before = display_pinyin(al, False)
                al[pos] = (b, zt)
                changes.append((f, before, display_pinyin(al, False), f'zhuyin hint ({z}) in the headword → tone {zt}'))
        fixed.append((f, al))
    # TOCFL tone marks on the wrong vowel (piàolìang) are normalized: record them
    raw_runs = {re.sub(r"[\s'’]", '', p).lower() for p in readings}
    for f, al in fixed[:1]:
        joined = ''.join(mark(b, t) if b != 'r' else 'r' for b, t in al if b)
        if joined.lower() not in raw_runs and not any(z for z in hints.get(f, {}).values()) and key not in manual['reading']:
            changes.append((f, ' / '.join(sorted(raw_runs)), display_pinyin(al, False), 'tone mark placement normalized'))
    # dedupe, canonical first
    seen = set()
    row.forms = []
    for f, al in fixed:
        if f not in seen:
            seen.add(f)
            row.forms.append((f, al))


def pos_group(pos: list[str]) -> str:
    p = pos[0]
    return 'V' if p in POS_V else p


def merge_rows(rows: list[Row], R) -> list[Entry]:
    by: dict[tuple[str, tuple], Entry] = {}
    for row in sorted(rows, key=lambda r: r.order):
        hz, al = row.forms[0]
        k = (hz, tuple(al))
        if k in by:
            e = by[k]
            e.level = min(e.level, row.level)
            for p in row.pos:
                if p not in e.pos:
                    e.pos.append(p)
            for f, fal in row.forms[1:]:
                e.forms.setdefault(f, fal)
            e.rows.append(row)
            if e.topic is None and row.topic:
                e.topic = row.topic
            continue
        by[k] = Entry(hz, al, {f: fal for f, fal in row.forms[1:]}, row.level, list(row.pos),
                      row.topic if row.level <= 3 else None, row.proper, row.order, [row])
    entries = sorted(by.values(), key=lambda e: (e.level, e.order))
    # multi-character words written once with a neutral tone and once with the full tone (麻煩 máfan / máfán)
    # are one word: keep the lowest-level reading, merge the rest into it.
    R['neutral_merges'] = []
    keep: list[Entry] = []
    first: dict[str, list[Entry]] = collections.defaultdict(list)
    for e in entries:
        tgt = None
        if len(e.hanzi) >= 2:
            for o in first[e.hanzi]:
                if [b for b, _ in o.syls] == [b for b, _ in e.syls] and all(
                        a == b or 5 in (a, b) for (_, a), (_, b) in zip(o.syls, e.syls)):
                    tgt = o
                    break
        if tgt is None:
            first[e.hanzi].append(e)
            keep.append(e)
            continue
        R['neutral_merges'].append((e.hanzi, e.pinyin, LEVEL_NAMES[e.level], tgt.pinyin))
        for p in e.pos:
            if p not in tgt.pos:
                tgt.pos.append(p)
        for f, fal in e.forms.items():
            tgt.forms.setdefault(f, fal)
        tgt.rows.extend(e.rows)
    entries = keep
    for e in entries:
        e.forms.pop(e.hanzi, None)
    R['merged'] = sum(len(e.rows) - 1 for e in entries)
    R['merged_examples'] = [(e.hanzi, e.pinyin, [LEVEL_NAMES[r.level] + ' ' + '/'.join(r.pos) for r in e.rows])
                            for e in entries if len(e.rows) > 1]
    groups = collections.defaultdict(list)
    for e in entries:
        groups[e.hanzi].append(e)
    R['homographs'] = {h: g for h, g in groups.items() if len(g) > 1}
    return entries


# ───────────────────────────── ids ─────────────────────────────

class Ids:
    def __init__(self, path: Path):
        self.path = path
        self.map: dict[tuple[str, str], str] = {}
        self.new: list[tuple[str, str, str]] = []
        if path.exists():
            for line in path.read_text(encoding='utf-8').splitlines():
                if not line or line.startswith('#'):
                    continue
                kind, key, id_ = line.split('\t')
                if (kind, key) in self.map:
                    sys.exit(f'ids.tsv: duplicate key {kind} {key}')
                self.map[(kind, key)] = id_
        self.next = {'w': 1 + max([int(v[1:]) for (k, _), v in self.map.items() if k == 'w'] or [0]),
                     's': 1 + max([int(v[1:]) for (k, _), v in self.map.items() if k == 's'] or [0])}

    def get(self, kind: str, key: str) -> str:
        if '\t' in key or '\n' in key:
            raise ValueError(key)
        if (kind, key) not in self.map:
            n = self.next[kind]
            self.next[kind] += 1
            id_ = f'w{n:05d}' if kind == 'w' else f's{n:06d}'
            self.map[(kind, key)] = id_
            self.new.append((kind, key, id_))
        return self.map[(kind, key)]

    def save(self):
        if not self.new and self.path.exists():
            return
        with open(self.path, 'a', encoding='utf-8') as f:
            if f.tell() == 0:
                f.write('# 點點 id registry — append-only, never edit or renumber. kind\tkey\tid\n')
                f.write('# word key: hanzi|numbered-pinyin|pos-group · sentence key: Traditional text\n')
            for kind, key, id_ in self.new:
                f.write(f'{kind}\t{key}\t{id_}\n')
        self.new = []


def word_key(e: Entry) -> str:
    return f'{e.hanzi}|{e.numbered}|{pos_group(e.rows[0].pos)}'


# ───────────────────────────── meanings ─────────────────────────────

def split_top(s: str, seps: str) -> list[str]:
    out, depth, cur = [], 0, ''
    for ch in s:
        if ch in '([':
            depth += 1
        elif ch in ')]':
            depth = max(0, depth - 1)
        if ch in seps and depth == 0:
            out.append(cur)
            cur = ''
        else:
            cur += ch
    out.append(cur)
    return [x.strip() for x in out if x.strip()]


DANGLING = re.compile(r'(\b(of|for|to|by|with|as|and|or|the|a|an|namely|e\.g\.|i\.e\.|such as|like|from|in)|[,:;(])\s*$', re.I)


def tidy_gloss(g: str) -> str | None:
    """Short learner gloss: no Han text, no CL:/pinyin brackets, long explanations trimmed to their head."""
    g = re.sub(r'\[[^\]]*\]', '', g)                       # pinyin in brackets
    g = re.sub(r'\s*\([^()]*\)', lambda m: '' if HAN_RE.search(m.group(0)) or 'CL:' in m.group(0) else m.group(0), g)
    g = re.sub(r'\s+', ' ', g).strip(' ;,.')
    cut = False
    m = HAN_RE.search(g)
    if m:  # cut before Han text ('contracted form of 不用' → dropped below; 'four seasons, namely: spring 春' → 'four seasons')
        g = re.split(r',? namely', g[:m.start()])[0]
        cut = True
    if len(g) > 40:  # drop explanatory parentheses first
        g = re.sub(r'\s*\([^()]*\)', '', g)
    if len(g) > 48:  # keep the head of a long gloss when it splits cleanly at a comma
        k = g.find(', ')
        g = g[:k] if k >= 3 else ''
        cut = True
    g = g.strip(' ;,.:')
    while cut and g and DANGLING.search(g):
        g = DANGLING.sub('', g).strip(' ;,.:')
    if not g or len(g) > 64 or HAN_RE.search(g) or g.count('(') != g.count(')'):
        return None
    return g


def cccc_glosses(text: str) -> list[str]:
    out = []
    for part in split_top(text, ';'):
        for g in split_top(part, ','):
            g = tidy_gloss(g)
            if g and g.lower() not in [x.lower() for x in out]:
                out.append(g)
    return out[:4]


SURNAME = re.compile(r'^surname [A-Z]')
DROP_GLOSS = re.compile(r'^(CL:|(old |archaic |erhua |japanese |korean )?variant of|see |see also|used in|Taiwan pr\.|also pr\.|also written|pr\. |abbr\. for|abbr\. of|\(Tw\) variant|\(old\)|\(archaic\)|\(dialect\)|\(Cantonese\)|\(Hokkien\)|\(Taiwanese|\(literary\)|\(classical\)|\(onom\.\)$)', re.I)
STRIP_PREFIX = re.compile(r'^\((bound form|coll\.|colloquial|Tw|Taiwan|polite|honorific|lit\.|fig\.|informal|formal|loanword|math\.|sports|computing|chemistry|physics|medicine|music|grammar|linguistics|zoology|botany|of a person|of sth)\)\s*', re.I)


def cedict_glosses(glosses: list[str], cap: int = 4) -> list[str]:
    out: list[str] = []
    for g in glosses:
        g = g.strip()
        if not g or DROP_GLOSS.match(g) or SURNAME.match(g):
            continue
        g = re.sub(r'\s*\(Taiwan pr\. \[[^\]]*\]\)', '', g)
        g = re.sub(r'\s*\(also pr\. \[[^\]]*\]\)', '', g)
        for part in split_top(g, ';'):
            while STRIP_PREFIX.match(part):
                part = STRIP_PREFIX.sub('', part)
            if DROP_GLOSS.match(part):
                continue
            part = tidy_gloss(part)
            if part and part.lower() not in [x.lower() for x in out]:
                out.append(part)
    return out[:cap]


def load_cccc():
    import xlrd
    b = xlrd.open_workbook(CCCC_XLS)
    out = []
    for s in b.sheets()[:3]:
        hdr = [clean(x) for x in s.row_values(1)]
        ci = {h: i for i, h in enumerate(hdr)}
        for i in range(2, s.nrows):
            r = s.row_values(i)
            hz, py, en = clean(r[ci['正體字']]), clean(r[ci['漢拼']]), clean(r[ci['英文']])
            pos = clean(r[ci['詞性']])
            if not hz or not en:
                continue
            forms = []
            for a in hz.split('/'):
                forms.extend(expand_parens(a.strip()))
            readings = []
            for p in py.split('/'):
                readings.extend(expand_parens(re.sub(r'\s+', '', p)))
            # one cell may hold several readings with their senses:
            #   'zhǒng;zhòng' + 'measure word …; to grow'   or   'particle(de): …; Verb(dé): …'
            senses: list[tuple[str | None, str]] = []
            labelled = re.findall(r'(?:^|;)\s*[A-Za-z]+\(([a-zāáǎàēéěèīíǐìōóǒòūúǔùüǖǘǚǜ]+)\)\s*:\s*([^;]*)', en)
            multi = [x for x in re.split(r'[;；]', py) if x.strip()]
            if labelled:
                senses = [(clean(rd), clean(g)) for rd, g in labelled]
            elif len(multi) > 1 and len(split_top(en, ';')) == len(multi):
                senses = list(zip([re.sub(r'\s+', '', x) for x in multi], split_top(en, ';')))
            else:
                senses = [(None, en)]
            out.append((forms, readings, senses, pos))
    return out


def pos_class(p: str) -> str:
    p = p.strip().lower()
    if p.startswith('v'):
        return 'V'
    if p.startswith(('adv',)):
        return 'Adv'
    if p in ('n', 'pron', 'n.', 'noun') or p.startswith('n'):
        return 'N'
    if p.startswith(('m', 'measure', 'cl')):
        return 'M'
    if p.startswith(('ptc', 'particle')):
        return 'Ptc'
    return p.capitalize()


def order_by_pos(glosses: list[str], pos: list[str]) -> list[str]:
    """Stable reorder of CC-CEDICT glosses so the sense matching the TOCFL part of speech comes first."""
    cls = {pos_class(p) for p in pos}
    if len(cls) != 1:
        return glosses
    c = cls.pop()

    def bad(g: str) -> int:
        gl = g.lower()
        verbish = gl.startswith('to ')
        clf = gl.startswith(('classifier', 'measure word', 'm.w.'))
        if c == 'V':
            return 0 if verbish else 1
        if c == 'M':
            return 0 if clf else 1
        if c in ('N', 'Adv', 'Ptc', 'Det', 'Conj', 'Prep'):
            return 1 if (verbish or clf) else 0
        return 0
    return sorted(glosses, key=bad)


def assign_meanings(entries: list[Entry], manual, R):
    cccc = load_cccc()
    R['cccc_rows'] = len(cccc)
    by_form = collections.defaultdict(list)
    for forms, readings, senses, cpos in cccc:
        for f in forms:
            by_form[f].append((readings, senses, cpos))
    homo = {h for h in R['homographs']}
    stats = collections.Counter()
    loose = []
    for e in entries:
        key = f'{e.hanzi}|{e.numbered}'
        if key in manual['meaning']:
            e.meanings = [g.strip() for g in manual['meaning'][key][0].split(';') if g.strip()][:4]
            e.meaning_source = 'manual'
            stats['manual'] += 1
            continue
        # CCCC: hanzi (or a form) match; reading must agree for homographs
        best = None
        is_homo = e.hanzi in homo
        for f in [e.hanzi] + list(e.forms):
            fal = e.syls if f == e.hanzi else e.forms[f]
            for readings, senses, cpos in by_form.get(f, []):
                for rd, en in senses:
                    rds = [rd] if rd else readings
                    al_ok = exact = False
                    for p in rds:
                        al = align(f, p)
                        if al:
                            if [(b.lower(), t) for b, t in al] == fal:
                                exact = True
                            if [b.lower() for b, _ in al] == [b for b, _ in fal]:
                                al_ok = True
                    if is_homo:
                        # homographs: exact reading, and a compatible part of speech
                        if not exact or (cpos and rd is None and
                                         (pos_class(cpos) == 'V') != any(pos_class(p) == 'V' for p in e.pos)):
                            continue
                    elif not (exact or al_ok or not rds):
                        continue
                    score = (0 if exact else 1, 0 if f == e.hanzi else 1)
                    if best is None or score < best[0]:
                        best = (score, en)
        if best:
            g = cccc_glosses(best[1])
            if g:
                e.meanings, e.meaning_source = g, 'cccc'
                stats['cccc'] += 1
                continue
        # CC-CEDICT matched on (traditional, pinyin)
        target = tuple(num(b, t) for b, t in e.syls if b)
        cands = []
        for f in [e.hanzi] + list(e.forms):
            ft = target if f == e.hanzi else tuple(num(b, t) for b, t in e.forms[f] if b)
            for sy, glosses, proper, tw in Ctx.cedict.get(f, []):
                sy2 = tuple('r' if x == 'r5' else x for x in sy)
                tw2 = tuple('r' if x == 'r5' else x for x in tw) if tw else None
                if sy2 == ft or tw2 == ft:
                    rank = 0
                elif tuple(re.sub(r'\d', '', x) for x in sy2) == tuple(re.sub(r'\d', '', x) for x in ft) and e.hanzi not in homo:
                    rank = 1
                elif e.hanzi not in homo:
                    rank = 3
                else:
                    continue
                g = cedict_glosses(glosses, cap=12)
                if g:
                    # common-noun entries before proper-noun ones (中文 'Chinese' is capitalised in CEDICT)
                    cands.append((rank, 0 if f == e.hanzi else 1, int(proper and not e.proper), -len(g), g, sy))
        if not cands:
            # CEDICT 'variant of X[pinyin]' → X's glosses with the same reading
            for f in [e.hanzi] + list(e.forms):
                for sy, glosses, proper, tw in Ctx.cedict.get(f, []):
                    for gl in glosses:
                        mv = re.match(r'(?:old )?variant of ([^\[|]+)(?:\|[^\[]+)?\[([^\]]+)\]', gl)
                        if not mv:
                            continue
                        tsy = tuple(x.lower().replace('u:', 'v') for x in mv.group(2).split())
                        for sy3, gl3, pr3, tw3 in Ctx.cedict.get(mv.group(1), []):
                            if sy3 == tsy and tuple('r' if x == 'r5' else x for x in sy3) in (target, tuple(target)):
                                g = cedict_glosses(gl3, cap=12)
                                if g:
                                    cands.append((2, 0, int(pr3 and not e.proper), -len(g), g, sy3))
        if not cands:
            # Taiwan variant spellings (汙染/污染, 晒/曬, 帳/賬): look up by the Simplified form, same reading only
            simp = Ctx.t2s.convert(e.hanzi)
            for trad, sy, glosses, proper, tw in Ctx.cedict_simp.get(simp, []):
                sy2 = tuple('r' if x == 'r5' else x for x in sy)
                tw2 = tuple('r' if x == 'r5' else x for x in tw) if tw else None
                tl = tuple(re.sub(r'\d', '', x) for x in sy2) == tuple(re.sub(r'\d', '', x) for x in target)
                if sy2 == target or tw2 == target or (tl and e.hanzi not in homo):
                    g = cedict_glosses(glosses, cap=12)
                    if g:
                        cands.append((2, 0, int(proper and not e.proper), -len(g), g, sy))
        if cands:
            cands.sort(key=lambda x: x[:4])
            rank = cands[0][0]
            # merge glosses of equally good entries (same reading, several lines)
            g = list(cands[0][4])
            for c in cands[1:]:
                if c[:3] == cands[0][:3]:
                    for x in c[4]:
                        if x.lower() not in [y.lower() for y in g]:
                            g.append(x)
            g = order_by_pos(g, e.pos)
            e.meanings, e.meaning_source = g[:4], 'cedict'
            stats['cedict' if rank < 2 else 'cedict-other-reading' if rank == 3 else 'cedict (variant)'] += 1
            if rank == 3:
                loose.append((e, ' '.join(cands[0][5])))
            continue
        e.meanings, e.meaning_source = [], 'none'
        stats['none'] += 1
    R['meaning_stats'] = stats
    R['meaning_loose'] = loose


# ───────────────────────────── sentences ─────────────────────────────

PUNCT_OK = set('，。？！、：；「」『』（）《》〈〉…—～·． ')
ASCII_PUNCT = {',': '，', '?': '？', '!': '！', ':': '：', ';': '；', '(': '（', ')': '）', '“': '「', '”': '」', '‘': '『', '’': '』', '"': '"'}
MAINLAND_FLAVOUR = ['咱們', '咱', '啥', '甭', '俺', '挺', '倍兒', '哥們', '搞定', '溜達', '幹嘛']  # soft penalty only
# bound morphemes that are not TOCFL entries on their own but are basic: no level, certain reading
FREE = {'們': ('men', 5), '些': ('xie', 1)}
# trailing particles: the reading of an enclosing dictionary compound (到了 dào liǎo, 穿著 chuān zhuó) is not used
SUFFIX_PARTICLES = set('了著得過地的')
PRON_ADV = {'我', '你', '妳', '他', '她', '它', '我們', '你們', '妳們', '他們', '她們', '咱們', '就', '還', '也', '都', '總',
            '又', '只', '可', '便', '一定', '總是', '真', '大家', '誰', '人', '自己'}
DEGREE = {'太', '很', '好', '真', '多', '非常', '比較', '更', '最', '那麼', '這麼', '有點', '這樣', '那樣', '夠', '還'}


def normalize_sentence(s: str) -> str:
    s = clean(s)
    s = ''.join(ASCII_PUNCT.get(c, c) for c in s)
    s = re.sub(r'\.$', '。', s)
    s = re.sub(r'(?<=[^\x00-\x7f])\s+(?=[^\x00-\x7f])', '', s)  # spaces between CJK
    return s.strip()


class Lexicon:
    """Segmentation dictionaries: list words (with readings), MOE words, CEDICT words, mainland terms."""

    def __init__(self, entries: list[Entry], mainland_terms: set[str]):
        self.entries = entries
        self.list: dict[str, list[tuple[int, list[tuple[str, int]], bool]]] = collections.defaultdict(list)
        for i, e in enumerate(entries):
            self.list[e.hanzi].append((i, e.syls, True))
            for f, al in e.forms.items():
                self.list[f].append((i, al, False))
        self.other = set()
        for t in Ctx.moe_words:
            if 2 <= len(t) <= 6:
                self.other.add(t)
        for t, lst in Ctx.cedict.items():
            if 2 <= len(t) <= 6 and all(is_han(c) for c in t):
                self.other.add(t)
        self.mainland = mainland_terms
        self.other |= mainland_terms
        self.names = {t for t, lst in Ctx.cedict.items() if lst and all(x[2] for x in lst) and len(t) >= 2}

    def cost(self, w: str) -> float | None:
        if w in self.list or w in FREE:
            return 1.0
        if len(w) >= 2 and w in self.other:
            return 1.6 + 0.5 * (len(w) - 1)   # a 2-char non-list word costs more than two list words
        if len(w) == 1:
            return 2.0
        return None

    def segment(self, run: str) -> list[str]:
        """Minimum-cost segmentation; ties go to the longer first token (forward maximum matching)."""
        n = len(run)
        best: list[float] = [0.0] * (n + 1)
        nxt = [n] * (n + 1)
        for i in range(n - 1, -1, -1):
            best[i] = float('inf')
            for j in range(min(n, i + 8), i, -1):
                c = self.cost(run[i:j])
                if c is not None and c + best[j] < best[i] - 1e-9:
                    best[i] = c + best[j]
                    nxt[i] = j
        out, i = [], 0
        while i < n:
            out.append(run[i:nxt[i]])
            i = nxt[i]
        return out

    def split_list_only(self, w: str) -> list[str] | None:
        n = len(w)
        best: list = [None] * (n + 1)
        best[0] = []
        for i in range(n):
            if best[i] is None:
                continue
            for j in range(i + 1, n + 1):
                if w[i:j] in self.list and (best[j] is None or len(best[i]) + 1 < len(best[j])):
                    best[j] = best[i] + [w[i:j]]
        return best[n]


def dict_reading(w: str) -> tuple[list[tuple[str, int]] | None, bool]:
    """Reading of non-list Han text from MOE (never CC-CEDICT's main reading).
    CC-CEDICT is only used to choose among MOE's readings. Returns (reading, certain)."""
    ced = [x for x in Ctx.cedict.get(w, [])]
    ced_sy = [tuple(s for s in (x[3] or x[0])) for x in ced]
    if w in Ctx.moe_words:
        rs = Ctx.moe_words[w]
        if len(rs) == 1:
            return rs[0], True
        for sy in ced_sy:
            for r in rs:
                if tuple(num(b, t) for b, t in r) == sy:
                    return r, True
        # several readings, none confirmed: certain only if they differ by neutral tone alone
        r0 = rs[0]
        same = all([b for b, _ in r] == [b for b, _ in r0] for r in rs)
        return r0, same
    out, certain = [], True
    for k, c in enumerate(w):
        cs = Ctx.moe_char_defs.get(c)
        if not cs:
            return None, False
        rs = list(cs)
        if len(rs) == 1:
            out.append(rs[0])
            continue
        pick = None
        for sy in ced_sy:
            if len(sy) == len(w):
                cand = from_num(sy[k]) if re.fullmatch(r'[a-zv]+[1-5]', sy[k]) else None
                if cand and (cand in cs or cand in Ctx.list_char_readings.get(c, ())):
                    pick = cand
                    break
        if pick is None and c in Ctx.list_char_readings:
            lr = Ctx.list_char_readings[c].most_common()
            if len(lr) == 1 or lr[0][1] >= 3 * lr[1][1]:
                pick = lr[0][0]
        if pick is None:
            pick = max(rs, key=lambda r: (cs[r], r[1] != 5))
            if len({b for b, t in rs if t != 5}) > 1 or len({(b, t) for b, t in rs if t != 5}) > 1:
                certain = False
        out.append(pick)
    return out, certain


@dataclass
class Sent:
    tid: int
    hanzi: str
    en: str
    converted: bool
    tokens: list[dict] = field(default_factory=list)
    level: int = 0
    n_han: int = 0
    n_names: int = 0
    n_uncertain: int = 0
    flavour: int = 0
    words: dict[int, int] = field(default_factory=dict)  # entry index → occurrences
    n_nonlist: int = 0
    id: str = ''
    audio: bool = False


def choose_sense(lex: Lexicon, surface: str, cands, prev: str, nxt: str, ctx: list[tuple[str, int]] | None):
    """cands: list of (entry index, reading, canonical). Returns (entry index, reading, certain)."""
    readings = {tuple(r) for _, r, _ in cands}
    canon = [c for c in cands if c[2]] or cands
    if len(readings) == 1:
        best = min(canon, key=lambda c: (lex.entries[c[0]].level, c[0]))
        return best[0], best[1], True
    if ctx:
        for c in sorted(cands, key=lambda c: (not c[2], lex.entries[c[0]].level)):
            if list(c[1]) == list(ctx):
                return c[0], c[1], True
        for c in sorted(cands, key=lambda c: (not c[2], lex.entries[c[0]].level)):
            if [b for b, _ in c[1]] == [b for b, _ in ctx]:
                return c[0], c[1], True

    def pick(base, tone=None):
        for c in sorted(cands, key=lambda c: (not c[2], lex.entries[c[0]].level)):
            if c[1][0][0] == base and (tone is None or c[1][0][1] == tone):
                return c[0], c[1], True
        return None

    r = None
    if surface == '得':
        if nxt[:1] == '到':
            r = pick('de', 2)
        elif prev in PRON_ADV and nxt and nxt[:1] not in PUNCT_OK and nxt[:1] not in '很太好':
            r = pick('dei', 3)
        else:
            r = pick('de', 5)
    elif surface == '還':
        if nxt[:1] in ('錢', '書', '給', '債', '清') or (prev[-1:] in '借要歸' and (not nxt or nxt[:1] in PUNCT_OK or nxt[:1] == '了')):
            r = pick('huan')
        else:
            r = pick('hai')
    elif surface == '長':
        if prev in DEGREE or prev[-1:] in '很太好真多更最':
            r = pick('chang')
        elif nxt[:1] in ('得', '大', '高', '出', '成', '滿', '胖', '相'):
            r = pick('zhang')
        else:
            r = pick('chang')
    elif surface == '地':
        pe = lex.list.get(prev)
        adv = False
        if pe:
            p = lex.entries[pe[0][0]].pos
            adv = any(x.startswith(('Vs', 'Adv')) for x in p)
        redup = (len(prev) >= 2 and prev[-1] == prev[-2]) or len(prev) >= 4
        if (adv or redup) and nxt and nxt[:1] not in PUNCT_OK and prev not in ('在', '的', '這', '那', '土', '草', '空', '本'):
            r = pick('de', 5)
        else:
            r = pick('di', 4)
    elif surface == '種':
        # measure word after a demonstrative/number (這種, 一種, 各種, 某種); otherwise the verb 'to plant'
        if prev[-1:] and prev[-1:] in '這那哪一二兩三四五六七八九十幾各每多某此該同本':
            r = pick('zhong', 3)
        elif not nxt or nxt[:1] in PUNCT_OK or nxt[:1] in '類子':
            r = pick('zhong', 3)
        else:
            r = pick('zhong', 4)
    elif surface == '行':
        r = pick('xing')
    elif surface == '哪':
        # the particle na only after -n words (天哪, 人哪); 你住哪？ is nǎ
        r = pick('na', 5) if prev[-1:] in ('天', '人', '們') and (not nxt or nxt[:1] in PUNCT_OK) else pick('na', 3)
    elif surface == '倒':
        r = pick('dao', 4) if nxt[:1] in ('是', '也', '不', '很', '還', '挺', '真', '水', '茶', '酒', '杯') else pick('dao', 3)
    elif surface == '重':
        r = pick('chong') if nxt[:1] and nxt[:1] in '新複覆來寫做說讀考蓋建修演播' else pick('zhong', 4)
    elif surface == '空':
        r = pick('kong', 4) if prev[-1:] in ('有', '沒') or nxt[:1] in ('兒', '閒', '位') else pick('kong', 1)
    elif surface == '假':
        r = pick('jia', 4) if prev[-1:] and prev[-1:] in '放請休暑寒病婚產度' or nxt[:1] in ('期', '日') else pick('jia', 3)
    elif surface == '數':
        r = (pick('shu', 4) if (prev[-1:] and prev[-1:] in '多少次人分歲號總單雙位倍引參函指變係') or
             (nxt[:1] and nxt[:1] in '百千萬十億月年日天次個以') else pick('shu', 3))
    elif surface == '處':
        if prev[-1:] and prev[-1:] in '之問票口務事住到各好壞益短長此某一何難用':
            r = pick('chu', 4)
        elif nxt[:1] and nxt[:1] in '理於在得罰境置':
            r = pick('chu', 3)
        else:
            r = pick('chu', 4)
    elif surface == '應':
        r = pick('ying', 4) if nxt[:1] and nxt[:1] in '付對用聘徵邀' else pick('ying', 1)
    elif surface == '炸':
        r = pick('zha', 4) if nxt[:1] and nxt[:1] in '彈藥開毀死傷' or prev[-1:] in ('爆', '轟') else pick('zha', 2)
    elif surface == '喂':
        r = pick('wei', 2) if not prev and (not nxt or nxt[:1] in PUNCT_OK) else pick('wei', 4)
    elif surface in ('教', '差', '稱', '匹', '縫', '調'):
        best = min(canon, key=lambda c: (lex.entries[c[0]].level, c[0]))
        r = (best[0], best[1], True)
    elif surface == '好':
        r = pick('hao', 3)
    elif surface == '了':
        # potential complement V不了 / V得了 → liǎo; otherwise the particle le
        r = pick('liao', 3) if prev[-1:] in ('不', '得') else pick('le', 5)
    elif surface == '著':
        r = pick('zhe', 5)
    elif surface == '和':
        r = pick('he', 2)
    elif surface == '會':
        r = pick('hui', 4)
    elif surface == '要':
        r = pick('yao', 4)
    elif surface in ('中',):
        r = pick('zhong', 1)
    elif surface == '給':
        r = pick('gei', 3)
    elif surface == '看':
        r = pick('kan', 4)
    elif surface == '少':
        r = pick('shao', 3)
    elif surface == '當':
        r = pick('dang', 1)
    elif surface == '為':
        r = pick('wei', 4)
    if r:
        return r
    # default: the lowest-level sense, forms included (應 → the form of 應該 yīng, not the Level 5 應 yìng)
    best = min(cands, key=lambda c: (lex.entries[c[0]].level, not c[2], c[0]))
    return best[0], best[1], False


UNCERTAIN: collections.Counter = collections.Counter()


def analyse_sentence(lex: Lexicon, text: str):
    """→ (tokens, info) or (None, reason)."""
    # runs
    runs: list[tuple[bool, str]] = []
    for c in text:
        h = is_han(c)
        if not h and c not in PUNCT_OK:
            return None, 'non-Han text (Latin letters, digits, symbols)'
        if runs and runs[-1][0] == h:
            runs[-1] = (h, runs[-1][1] + c)
        else:
            runs.append((h, c))
    toks: list[tuple[str, str]] = []  # (kind, text)
    for h, run in runs:
        if not h:
            toks.append(('p', run))
            continue
        for w in lex.segment(run):
            toks.append(('h', w))
    # expand: non-list multi-char tokens that split fully into list words
    expanded: list[tuple[str, str, list | None]] = []  # kind, text, ctx reading
    for kind, w in toks:
        if kind == 'h' and w not in lex.list and len(w) >= 2:
            if w in lex.mainland:
                return None, 'mainland term'
            parts = lex.split_list_only(w)
            if parts and w not in lex.names:
                rd, cert = dict_reading(w)
                k = 0
                for pi, p in enumerate(parts):
                    ctx = rd[k:k + len(p)] if rd and cert else None
                    if p in SUFFIX_PARTICLES and pi == len(parts) - 1:
                        ctx = None
                    expanded.append(('h', p, ctx))
                    k += len(p)
                continue
        expanded.append((kind, w, None))
    tokens, info = [], {'level': 0, 'names': 0, 'uncertain': 0, 'words': collections.Counter(), 'han': 0, 'flavour': 0,
                        'nonlist': 0}
    for i, (kind, w, ctx) in enumerate(expanded):
        if kind == 'p':
            tokens.append({'t': w})
            continue
        info['han'] += len(w)
        prev = expanded[i - 1][1] if i > 0 else ''
        nxt = expanded[i + 1][1] if i + 1 < len(expanded) else ''
        if w in lex.list:
            idx, rd, certain = choose_sense(lex, w, lex.list[w], prev, nxt, ctx)
            if not certain:
                info['uncertain'] += 1
                UNCERTAIN[w + ' ' + display_pinyin(rd, False)] += 1
            e = lex.entries[idx]
            info['level'] = max(info['level'], e.level)
            info['words'][idx] += 1
            tokens.append({'t': w, 'w': idx, 'syl': [mark(b, t) for b, t in rd], 'tones': [t for _, t in rd]})
            continue
        if w in FREE:
            b, t = FREE[w]
            tokens.append({'t': w, 'syl': [mark(b, t)], 'tones': [t]})
            continue
        if any(m in w for m in lex.mainland):
            return None, 'mainland term'
        if len(w) >= 2 and w.endswith('兒') and w not in Ctx.moe_words:
            rd, certain = dict_reading(w[:-1])
            if rd is not None:
                rd = rd + [('r', 5)]
                info['flavour'] += 1   # erhua outside the list reads as mainland speech
        else:
            rd, certain = dict_reading(w)
        if rd is None:
            return None, 'Han text without a Taiwan (MOE) reading'
        if w in lex.names:
            info['names'] += 1
        else:
            # not a list word: estimated from its characters (first list level + 2), unknown characters → 6
            est = max((Ctx.char_level.get(c, LEVEL_NONLIST) for c in w), default=LEVEL_NONLIST)
            info['level'] = max(info['level'], min(LEVEL_NONLIST, est + 2))
            info['nonlist'] += 1
        if not certain:
            info['uncertain'] += 1
            UNCERTAIN[w + ' ' + display_pinyin(rd, False) + ' (MOE)'] += 1
        tokens.append({'t': w, 'syl': [mark(b, t) for b, t in rd], 'tones': [t for _, t in rd]})
    # mainland terms may also span tokens (漢堡 + 包 = 漢堡包); allowed only inside a longer list word (摩托 in 摩托車)
    spans, i = [], 0
    for t in tokens:
        if 'w' in t:
            spans.append((i, i + len(t['t'])))
        i += len(t['t'])
    for term in lex.mainland:
        for m in re.finditer(re.escape(term), text):
            if not any(a <= m.start() and m.end() <= b and b - a > len(term) for a, b in spans):
                return None, 'mainland term'
    for f in MAINLAND_FLAVOUR:
        if f in text:
            info['flavour'] += 1
    # erhua 兒 tokens not belonging to a list word (mainland-flavoured speech)
    for t in tokens:
        if t['t'] == '兒' and 'w' not in t:
            info['flavour'] += 1
    return tokens, info


# TOCFL words that OpenCC s2twp would rewrite (菜單 → 選單, 消息 → 訊息): they are Taiwan words, keep them.
PROTECT: dict[str, str] = {}


def build_protect(entries: list[Entry], R):
    for e in entries:
        for f in [e.hanzi, *e.forms]:
            if len(f) >= 2 and Ctx.s2twp.convert(f) != f:
                PROTECT[f] = f
                PROTECT.setdefault(Ctx.t2s.convert(f), f)
    R['protect'] = sorted({v for v in PROTECT.values()})


def to_taiwan(text: str) -> str:
    """OpenCC s2twp (Simplified → Traditional, Taiwan standard + phrases), with PROTECT words kept."""
    keep = {}
    for i, (k, v) in enumerate(sorted(PROTECT.items(), key=lambda kv: -len(kv[0]))):
        ph = chr(0xF0000 + i)
        if k in text:
            text = text.replace(k, ph)
            keep[ph] = v
    out = Ctx.s2twp.convert(text)
    for ph, v in keep.items():
        out = out.replace(ph, v)
    return out


def load_tatoeba(R):
    links = collections.defaultdict(list)
    with bz2.open(src('tatoeba_links'), 'rt', encoding='utf-8') as f:
        for line in f:
            a, b = line.rstrip('\n').split('\t')[:2]
            links[int(a)].append(int(b))
    need = {x for v in links.values() for x in v}
    eng = {}
    with bz2.open(src('tatoeba_eng'), 'rt', encoding='utf-8') as f:
        for line in f:
            parts = line.rstrip('\n').split('\t')
            if len(parts) >= 3 and int(parts[0]) in need:
                eng[int(parts[0])] = parts[2].strip()
    cmn = []
    with bz2.open(src('tatoeba_cmn'), 'rt', encoding='utf-8') as f:
        for line in f:
            parts = line.rstrip('\n').split('\t')
            if len(parts) >= 3:
                cmn.append((int(parts[0]), parts[2]))
    R['tatoeba_cmn'] = len(cmn)
    return cmn, links, eng


def build_sentences(entries: list[Entry], mainland_terms: set[str], R):
    lex = Lexicon(entries, mainland_terms)
    cmn, links, eng = load_tatoeba(R)
    rejected = collections.Counter()
    simp_only = simplified_only_chars()
    sents: dict[str, Sent] = {}
    for tid, raw in sorted(cmn):
        ens = sorted(x for x in links.get(tid, []) if x in eng)
        if not ens:
            rejected['no English translation'] += 1
            continue
        text = normalize_sentence(raw)
        conv = normalize_sentence(to_taiwan(text))
        has_simp = conv != normalize_sentence(Ctx.t2tw.convert(text))
        if any(c in simp_only for c in conv):
            rejected['Simplified characters left after conversion'] += 1
            continue
        if any(p in conv for p in POLITICAL):
            rejected['about real politicians or parties'] += 1
            continue
        if '里' in LI_OK.sub('', conv):
            rejected['Simplified 里 left where Taiwan writes 裡'] += 1
            continue
        han = sum(1 for c in conv if is_han(c))
        if han < 3:
            rejected['too short (< 3 Han characters)'] += 1
            continue
        if han > 30:
            rejected['too long (> 30 Han characters)'] += 1
            continue
        if conv in sents:
            rejected['duplicate (same Traditional text)'] += 1
            continue
        tokens, info = analyse_sentence(lex, conv)
        if tokens is None:
            rejected[info] += 1
            continue
        s = Sent(tid, conv, eng[ens[0]], has_simp, tokens, info['level'], info['han'], info['names'],
                 info['uncertain'], info['flavour'], dict(info['words']), n_nonlist=info['nonlist'])
        sents[conv] = s
    R['sent_valid'] = len(sents)
    R['sent_rejected'] = rejected
    return lex, sents


TARGET_LEN = {0: 6, 1: 7, 2: 8, 3: 10, 4: 12, 5: 13, 6: 14}


def rank(e: Entry, s: Sent) -> float:
    L = e.level
    n = s.n_han
    t = TARGET_LEN[L]
    sc = (n - t) * 0.6 if n > t else (t - n) * 0.35
    sc += max(0, s.level - L) * 2.5
    sc += s.n_names * 1.5 + s.n_nonlist * 1.0 + s.n_uncertain * 8 + s.flavour * 3 + (0.8 if s.converted else 0)
    if s.hanzi.count('「') or s.hanzi.count('（'):
        sc += 1
    return sc


def select_sentences(entries: list[Entry], sents: dict[str, Sent], R):
    per_word = collections.defaultdict(list)
    for s in sents.values():
        for idx in s.words:
            e = entries[idx]
            if s.level > e.level + 1:
                continue
            if all(t.get('w') == idx for t in s.tokens if 'syl' in t):
                continue  # the sentence is just the word itself
            per_word[idx].append(s)
    chosen: dict[str, Sent] = {}
    for idx, e in enumerate(entries):
        cand = sorted(per_word.get(idx, []), key=lambda s: (rank(e, s), s.n_han, s.tid))
        picked = []
        seen_core = set()
        for s in cand:
            core = re.sub(r'[^㐀-鿿]', '', s.hanzi)
            if core in seen_core:
                continue
            seen_core.add(core)
            picked.append(s)
            if len(picked) == MAX_SENTENCES_PER_WORD:
                break
        e.sentences = [s.hanzi for s in picked]  # ids later
        for s in picked:
            chosen[s.hanzi] = s
    return chosen


# ───────────────────────────── characters ─────────────────────────────

def simplified_only_chars(tocfl_chars: set[str] | None = None) -> set[str]:
    """Characters that OpenCC s2t converts and t2s leaves alone (i.e. Simplified forms), minus
    characters the TOCFL list itself uses (台, 里, 干 … are also valid Traditional characters)."""
    if getattr(Ctx, '_simp', None) is not None and tocfl_chars is None:
        return Ctx._simp
    import opencc
    s2t, t2s = opencc.OpenCC('s2t'), opencc.OpenCC('t2s')
    keep = tocfl_chars if tocfl_chars is not None else Ctx.tocfl_chars
    cand = set()
    for lo, hi in ((0x4e00, 0x9fff), (0x3400, 0x4dbf)):
        for i in range(lo, hi + 1):
            c = chr(i)
            if s2t.convert(c) != c and t2s.convert(c) == c and c not in keep:
                cand.add(c)
    if tocfl_chars is None:
        Ctx._simp = cand
    return cand


IDC = set('⿰⿱⿲⿳⿴⿵⿶⿷⿸⿹⿺⿻？')
CHAR_MEANINGS = 3
VARIANT_OF = re.compile(r'(?:old |archaic )?variant of ([^\[|]+)(?:\|[^\[]+)?\[([^\]]+)\]')


LITERARY = re.compile(r'^\((literary|old|archaic|classical|formal)\)\s*', re.I)
USED_IN = re.compile(r'used in ([^\[|,]+)')


def _char_glosses(glosses: list[str]) -> tuple[list[str], list[str]]:
    """CC-CEDICT glosses of one character entry → (plain senses, odd senses shown only after them):
    literary/old/dialect senses, 'opposite: …', bare digits. A leading '(math.)' / '(after a number)' note is
    dropped; a long gloss is cut to its head ('aspect particle indicating action')."""
    main: list[str] = []
    late: list[str] = []
    for g in glosses:
        g = re.sub(r'\s*\((Taiwan|also|colloquial) pr\.[^()]*\)', '', g.strip())
        if g.startswith('(') and g.endswith(')') and g.count('(') == 1:
            g = g[1:-1].strip()  # '(prefix indicating ordinal number, as in 第六 "sixth")'
        if ': ' in g and not HAN_RE.search(g):
            head, tail = g.split(': ', 1)
            items = split_top(tail, ',')
            # '… greater than 1: some, a few, several' → the list; 'structural particle: used after …' → the head
            g = '; '.join(items) if all(len(x) <= 16 for x in items) else head
        lit = bool(LITERARY.match(g))
        g = LITERARY.sub('', g)
        for part in split_top(g, ';'):
            odd = lit
            m = re.match(r'^\(([^()]*)\)\s*(\S.*)$', part)
            if m:
                note = m.group(1).lower()
                odd = odd or 'dialect' in note or bool(LITERARY.match(f'({note})')) or note.startswith('opposite')
                part = m.group(2)
            if re.match(r'^(opposite|antonym)\b', part, re.I):
                continue
            got = cedict_glosses([part], cap=8)
            if not got and len(part) > 40 and not DROP_GLOSS.match(part) and not HAN_RE.search(part):
                head = part[:40].rsplit(' ', 1)[0]
                head = re.split(r' (?:that|which|when|where) ', head)[0]
                while head and DANGLING.search(head):
                    head = DANGLING.sub('', head).strip(' ;,.:')
                got = [head] if head else []
            for x in got:
                if len(x) > 24 and x.endswith(')') and '(' in x and not x.startswith('('):
                    x = x[:x.rindex('(')].strip()  # 'to be (followed by substantives only)' → 'to be'
                if not x or re.fullmatch(r'[\d.,]+', x):
                    continue
                odd = odd or bool(re.search(r'earthly branch|heavenly stem|compass point|°', x))
                (late if odd or x.startswith('(') or len(x) > 32 else main).append(x)
    return main, late


def char_meanings(c: str, readings: list[str], cedict: dict | None = None,
                  word_gloss=None) -> list[str]:
    """At most 3 short English glosses for a character on its own, from CC-CEDICT single-character entries.
    Prefers the entry whose reading (or 'Taiwan pr.') matches the character's TOCFL readings, in their order;
    then the same syllable with another tone; then any reading. Common senses before proper-noun lines and
    before literary/odd senses; surname-only senses only when nothing else is left. 'variant of X[py]' lines
    borrow X's glosses. A bound character ('used in 垃圾') becomes 'in 垃圾 (garbage)' via `word_gloss`."""
    cedict = Ctx.cedict if cedict is None else cedict
    want = []
    for s in readings:
        try:
            b, t = split_tone(s)
        except ValueError:
            continue
        if b and b != 'r':
            want.append(num(b, t))
    bare = [re.sub(r'\d', '', x) for x in want]

    def rank_of(sy: tuple, tw: tuple | None) -> int:
        r = sy[0]
        if r in want:
            return want.index(r)
        if tw and len(tw) == 1 and tw[0] in want:
            return want.index(tw[0])
        if re.sub(r'\d', '', r) in bare:
            return 10
        return 20

    cands = []
    bound: list[tuple[int, str]] = []
    for sy, glosses, proper, tw in cedict.get(c, []):
        if len(sy) != 1:
            continue
        rk = rank_of(sy, tw)
        main, late = _char_glosses(glosses)
        if not main and not late:  # 'variant of X[py]' → X's glosses with that reading
            for gl in glosses:
                mv = VARIANT_OF.match(gl.strip())
                if not mv or len(mv.group(1)) != 1:
                    continue
                tsy = tuple(x.lower().replace('u:', 'v') for x in mv.group(2).split())
                for sy3, gl3, pr3, _tw3 in cedict.get(mv.group(1), []):
                    if sy3 == tsy and not pr3:
                        m3, l3 = _char_glosses(gl3)
                        main += m3
                        late += l3
        if main or late:
            cands.append((rk, int(proper), main, late))
        for gl in glosses:
            mu = USED_IN.match(gl.strip())
            if mu and c in mu.group(1):
                bound.append((rk, mu.group(1).strip()))
    if cands:
        cands.sort(key=lambda x: x[:2])
        best = cands[0][:2]
        out: list[str] = []
        # odd senses only when there is no plain one
        parts = (2,) if any(cd[2] for cd in cands if cd[:2] == best) else (3,)
        for part in parts:
            for cd in cands:
                if cd[:2] != best:
                    continue
                for x in cd[part]:
                    if x.lower() not in [y.lower() for y in out]:
                        out.append(x)
        return out[:CHAR_MEANINGS]
    # a bound character: name the word it lives in
    if word_gloss:
        words = [w for _, w in sorted(bound)] + [None]
        for w in words:
            hit = word_gloss(c, w)
            if hit:
                return [f'in {hit[0]} ({hit[1]})' if hit[1] else f'in {hit[0]}']
    # nothing but surname senses: keep 'surname X' rather than nothing
    for sy, glosses, proper, tw in cedict.get(c, []):
        for gl in glosses:
            if SURNAME.match(gl.strip()):
                return [gl.strip()[:32]]
    return []


def build_chars(entries: list[Entry], R):
    mmah = load_mmah()
    strokes = load_unihan_strokes()
    info: dict[str, dict] = {}
    for e in entries:
        for f, al in [(e.hanzi, e.syls)] + list(e.forms.items()):
            for c, (b, t) in zip(f, al):
                if not is_han(c):
                    continue
                d = info.setdefault(c, {'c': c, 'syl': [], 'firstLevel': e.level})
                d['firstLevel'] = min(d['firstLevel'], e.level)
                if b and b != 'r':
                    s = mark(b, t)
                    if s not in d['syl']:
                        d['syl'].append(s)
    by_form = {}
    for e in sorted(entries, key=lambda e: (e.level, e.order)):
        for f in [e.hanzi, *e.forms]:
            by_form.setdefault(f, e)

    def word_gloss(c: str, w: str | None):
        """(word, first meaning) for the list word `w`, or for the first list word containing `c`."""
        if w:
            e = by_form.get(w)
            return (w, e.meanings[0] if e and e.meanings else '') if e or HAN_RE.search(w) else None
        for f, e in by_form.items():
            if c in f and len(f) > 1 and e.meanings:
                return (f, e.meanings[0])
        return None

    missing_mmah = []
    for c, d in info.items():
        m = mmah.get(c)
        if m:
            if m.get('radical'):
                d['radical'] = m['radical']
            parts = [x for x in (m.get('decomposition') or '') if x not in IDC]
            if parts and parts != [c]:
                d['parts'] = parts
        else:
            missing_mmah.append(c)
        if c in strokes:
            d['strokes'] = strokes[c]
        g = char_meanings(c, d['syl'], word_gloss=word_gloss)
        if g:
            d['meanings'] = g
    R['chars_missing_mmah'] = missing_mmah
    R['chars_meanings'] = (sum(1 for d in info.values() if d.get('meanings')), len(info),
                           [c for c, d in info.items() if not d.get('meanings')])
    out = sorted(info.values(), key=lambda d: (d['firstLevel'], min((e.order for e in entries if d['c'] in e.hanzi), default=10**9), d['c']))
    keyorder = ['c', 'syl', 'radical', 'parts', 'strokes', 'firstLevel', 'meanings']
    return [{k: d[k] for k in keyorder if k in d} for d in out]


# ───────────────────────────── audio ─────────────────────────────

def _tts_job(job):
    """(out_path, text, bitrate) → (out_path, duration_s, rms, error)."""
    out, text, br = job
    tmp = out + '.tmp.wav'
    try:
        n_han = sum(1 for c in text if is_han(c))
        for attempt in range(4):  # the voice sometimes returns silence on a cold start: retry
            subprocess.run(['say', '-v', 'Meijia', '-o', tmp, '--file-format=WAVE', '--data-format=LEI16@22050', text],
                           check=True, capture_output=True, timeout=60)
            with wave.open(tmp) as w:
                n = w.getnframes()
                rate = w.getframerate()
                pcm = array('h', w.readframes(n))
            dur = n / rate if rate else 0
            rms = (sum(x * x for x in pcm[::4]) / max(1, len(pcm[::4]))) ** 0.5
            if rms >= 300 and dur >= max(0.15, 0.1 * n_han):
                break
        else:
            return out, dur, rms, f'silent or too short after retries ({dur:.2f}s, rms {rms:.0f})'
        subprocess.run(['afconvert', '-f', 'm4af', '-d', 'aac@22050', '-c', '1', '-b', str(br), tmp, out + '.tmp.m4a'],
                       check=True, capture_output=True, timeout=60)
        os.replace(out + '.tmp.m4a', out)
        return out, dur, rms, ''
    except Exception as ex:  # noqa: BLE001 — reported, never fatal
        return out, 0, 0, str(ex)[:200]
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _check_job(job):
    """(m4a path, text) → (path, duration_s, rms): decode and measure an existing file."""
    path, text = job
    tmp = path + '.chk.wav'
    try:
        subprocess.run(['afconvert', '-f', 'WAVE', '-d', 'LEI16', path, tmp], check=True, capture_output=True, timeout=60)
        with wave.open(tmp) as w:
            n, rate = w.getnframes(), w.getframerate()
            pcm = array('h', w.readframes(n))
        return path, (n / rate if rate else 0), (sum(x * x for x in pcm[::4]) / max(1, len(pcm[::4]))) ** 0.5
    except Exception:  # noqa: BLE001
        return path, 0.0, 0.0
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def homophone_index(list_chars: dict[str, int]) -> dict[tuple[str, int], str]:
    """(base, tone) → a character whose only MOE reading is that syllable (list characters first, lowest level,
    then the best-documented one)."""
    best: dict[tuple[str, int], tuple] = {}
    for c, rs in Ctx.moe_char_defs.items():
        if len(rs) != 1:
            continue
        (r, n), = rs.items()
        # common characters only (rare ones may be silent in Meijia): a list character, or one CC-CEDICT
        # also gives with exactly this reading
        ced = {x[0] for x in Ctx.cedict.get(c, []) if not x[2]}
        if c not in list_chars and ced != {(num(*r),)}:
            continue
        key = (list_chars.get(c, 99), -n, c)
        if r not in best or key < best[r][0]:
            best[r] = (key, c)
    return {r: v[1] for r, v in best.items()}


def make_audio(entries: list[Entry], chosen: list[Sent], enabled: bool, R, verify: bool = False):
    (OUT / 'audio' / 'w').mkdir(parents=True, exist_ok=True)
    (OUT / 'audio' / 's').mkdir(parents=True, exist_ok=True)
    stamps = {}
    if AUDIO_TSV.exists():
        for line in AUDIO_TSV.read_text(encoding='utf-8').splitlines():
            if line and not line.startswith('#'):
                k, h = line.split('\t')
                stamps[k] = h
    list_chars = {}
    for e in entries:
        for c in e.hanzi:
            list_chars[c] = min(list_chars.get(c, 99), e.level)
    want, notes = {}, []
    homo_idx = homophone_index(list_chars)
    no_audio_poly = []
    for e in entries:
        if e.level > AUDIO_MAX_LEVEL:
            continue
        text = e.hanzi
        if len(e.hanzi) == 1 and is_han(e.hanzi):
            # Only TOCFL homographs (好 hǎo/hào, 長 cháng/zhǎng …) are at risk: Meijia may read the other sense.
            target = e.syls[0]
            if e.hanzi in R['homographs']:
                if target[1] == 5 or not SINGLE_CHAR_HOMOPHONE_AUDIO:
                    no_audio_poly.append((e, 'neutral tone' if target[1] == 5 else 'polyphone'))
                    continue
                h = homo_idx.get(target)
                if not h:
                    no_audio_poly.append((e, 'no common one-reading homophone'))
                    continue
                text = h
                notes.append((e, h))
        want[f'w/{e.id}'] = text
    for s in chosen:
        if s.audio:
            want[f's/{s.id}'] = s.hanzi
    R['audio_verified'] = None
    if verify:
        # decode every existing file; silent or too-short ones are deleted and regenerated below
        jobs = [(str(OUT / 'audio' / f'{k}.m4a'), t) for k, t in want.items() if (OUT / 'audio' / f'{k}.m4a').exists()]
        bad = []
        with ProcessPoolExecutor(max_workers=max(2, (os.cpu_count() or 4) - 1)) as ex:
            for path, dur, rms in ex.map(_check_job, jobs, chunksize=32):
                text = dict(jobs)[path]
                if rms < 300 or dur < max(0.15, 0.1 * sum(1 for c in text if is_han(c))):
                    bad.append((Path(path).stem, text, f'{dur:.2f}s rms {rms:.0f}'))
                    os.remove(path)
        R['audio_verified'] = (len(jobs), bad)
        print(f'audio: verified {len(jobs)} files, {len(bad)} bad → regenerated', flush=True)
    todo, wanted_hash = [], {}
    for k, text in want.items():
        br = 32000 if k.startswith('w/') else 24000
        h = hashlib.sha1(f'Meijia|{br}|{text}'.encode()).hexdigest()[:16]
        wanted_hash[k] = h
        path = OUT / 'audio' / f'{k}.m4a'
        if path.exists() and stamps.get(k) == h:
            continue
        todo.append((k, h, (str(path), text, br)))
    results = {}
    if enabled and todo:
        print(f'audio: generating {len(todo)} files …', flush=True)
        with ProcessPoolExecutor(max_workers=max(2, (os.cpu_count() or 4) - 1)) as ex:
            for (k, h, job), res in zip(todo, ex.map(_tts_job, [j for _, _, j in todo], chunksize=8)):
                results[k] = res
                if not res[3]:
                    stamps[k] = h
    elif todo:
        print(f'audio: {len(todo)} files missing or stale (skipped: --no-audio)')
    # remove stale files no longer wanted
    for sub in ('w', 's'):
        for p in (OUT / 'audio' / sub).glob('*'):
            k = f'{sub}/{p.stem}'
            if p.suffix != '.m4a' or k not in want:
                p.unlink()
                stamps.pop(k, None)
    AUDIO_TSV.write_text('# audio stamps (generated): file\tsha1(voice|bitrate|text)\n' +
                         ''.join(f'{k}\t{stamps[k]}\n' for k in sorted(stamps) if k in want), encoding='utf-8')
    have = {k for k in want if (OUT / 'audio' / f'{k}.m4a').exists() and stamps.get(k) == wanted_hash[k]}
    flagged = []
    for k, (path, dur, rms, err) in results.items():
        if err:
            flagged.append((k, want[k], 'error: ' + err))
        elif dur < 0.15 or rms < 300:
            flagged.append((k, want[k], f'suspicious: {dur:.2f}s, rms {rms:.0f}'))
    for k, text, why in flagged:
        if why.startswith('error'):
            have.discard(k)
    # duration sanity on generated sentence files: chars per second
    slow = [(k, want[k], f'{results[k][1]:.2f}s') for k in results if k.startswith('s/') and not results[k][3]
            and results[k][1] < 0.12 * sum(1 for c in want[k] if is_han(c))]
    flagged.extend((k, t, 'too short for its text: ' + d) for k, t, d in slow)
    for e in entries:
        e.audio = f'w/{e.id}' in have
    for s in chosen:
        s.audio = f's/{s.id}' in have
    R['audio_flagged'] = flagged
    R['audio_no_poly'] = no_audio_poly
    R['audio_homophone'] = notes
    R['audio_generated'] = len([r for r in results.values() if not r[3]])
    R['audio_durations'] = [r[1] for r in results.values() if not r[3]]


# ───────────────────────────── placement bank ─────────────────────────────

PSEUDO_PER_LEVEL = 80
PSEUDO_THREE_SHARE = {4: 0.25, 5: 0.3, 6: 0.3}   # share of three-character pseudowords at the higher levels
# Pronouns, particles and suffixes read as a phrase ("他起", "小們"), not as a made-up word: never used.
PSEUDO_SKIP_CHARS = set('我你妳您他她它牠們的了著過得地嗎呢吧啊呀哪兒子')


def make_pseudowords(entries: list[Entry], banned: set[str], sentence_texts: list[str], simp_only: set[str],
                     per_level: int = PSEUDO_PER_LEVEL) -> dict[int, list[str]]:
    """Level-test pseudowords (types.ts PlacementBank): per level, Han strings recombined from characters of
    that level's words — the first character from a word's first position, the next from another word's
    second position (three-character ones take a middle character too) — rejected when any two- or
    more-character piece of it is a list word/form or a dictionary headword (`banned`), when it appears
    inside any sentence, or when it uses a Simplified-only character. Deterministic."""
    import random
    joined = '\n'.join(sentence_texts)
    out: dict[int, list[str]] = {}
    for lv in range(7):
        words = sorted((e for e in entries if e.level == lv), key=lambda e: e.order)
        firsts, lasts, mids = [], [], []
        for e in words:
            for f in [e.hanzi, *e.forms]:
                if len(f) < 2 or not all(is_han(c) for c in f) or any(c in simp_only for c in f):
                    continue
                firsts.append(f[0])
                lasts.append(f[-1])
                mids.append(f[1] if len(f) >= 3 else f[0])
        firsts, lasts, mids = (sorted(set(x) - PSEUDO_SKIP_CHARS) for x in (firsts, lasts, mids))
        if not firsts or not lasts or not mids:
            out[lv] = []
            continue
        rng = random.Random(f'placement-pseudo-{lv}')
        three_target = round(per_level * PSEUDO_THREE_SHARE.get(lv, 0))
        picked: list[str] = []
        seen: set[str] = set()
        n3 = 0
        tries = 0
        while len(picked) < per_level and tries < 200_000:
            tries += 1
            three = n3 < three_target and (len(picked) - n3 >= per_level - three_target or rng.random() < 0.5)
            p = rng.choice(firsts) + (rng.choice(mids) if three else '') + rng.choice(lasts)
            if p in seen or len(set(p)) < len(p):
                continue
            seen.add(p)
            pieces = {p[i:j] for i in range(len(p)) for j in range(i + 2, len(p) + 1)}
            if pieces & banned or p in joined:
                continue
            picked.append(p)
            n3 += len(p) == 3
        out[lv] = picked
    return out


def make_s2t(texts: list[str], t2s) -> dict[str, str]:
    """Simplified → Traditional for every Han character of `texts` whose Simplified form differs (types.ts
    PlacementBank.s2t), so typed level-test answers from a Simplified keyboard still score. One Simplified
    character can stand for several Traditional ones (发 → 發髮): the value lists them, most frequent first.
    `t2s` is an OpenCC converter (or anything with .convert)."""
    freq = collections.Counter(c for t in texts for c in t if is_han(c))
    out: dict[str, list[str]] = {}
    for c in sorted(freq, key=lambda c: (-freq[c], c)):
        simp = t2s.convert(c)
        if simp == c or len(simp) != 1 or not is_han(simp):
            continue
        out.setdefault(simp, []).append(c)
    return {k: ''.join(v) for k, v in sorted(out.items())}


def build_placement(entries: list[Entry], sents: dict, R, pack_texts: list[str] | None = None) -> dict:
    banned = {f for e in entries for f in [e.hanzi, *e.forms]}
    banned |= set(Ctx.cedict) | set(Ctx.moe_words)
    texts = sorted(sents)  # every validated sentence (a superset of the listed ones)
    pseudo = make_pseudowords(entries, banned, texts, simplified_only_chars())
    R['pseudo_counts'] = {lv: len(v) for lv, v in pseudo.items()}
    # Characters the level test can expect as typed answers: the pack's sentences and the list's words.
    forms = [f for e in entries for f in [e.hanzi, *e.forms]]
    s2t = make_s2t((pack_texts if pack_texts is not None else texts) + forms, Ctx.t2s)
    R['s2t_count'] = len(s2t)
    return {'pseudo': {str(lv): v for lv, v in pseudo.items()}, 's2t': s2t}


# ───────────────────────────── output ─────────────────────────────

def dumps(x) -> str:
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))


def word_json(e: Entry, sid: dict[str, str]) -> dict:
    d = {'id': e.id, 'hanzi': e.hanzi, 'forms': list(e.forms), 'pinyin': e.pinyin,
         'syl': [mark(b, t) for b, t in e.syls], 'tones': [t for _, t in e.syls],
         'zhuyin': [zhuyin(b, t) for b, t in e.syls], 'level': e.level, 'pos': '/'.join(e.pos),
         'topic': e.topic, 'meanings': e.meanings, 'meaningSource': e.meaning_source}
    if e.sense_note:
        d['senseNote'] = e.sense_note
    if e.mainland:
        d['mainland'] = e.mainland
    if e.proper:
        d['proper'] = True
    d['audio'] = e.audio
    d['sentences'] = [sid[h] for h in e.sentences]
    return d


def sentence_json(s: Sent, entries: list[Entry]) -> dict:
    toks = []
    for t in s.tokens:
        d = {'t': t['t']}
        if 'w' in t:
            d['w'] = entries[t['w']].id
        if 'syl' in t:
            d['syl'] = t['syl']
            d['tones'] = t['tones']
        toks.append(d)
    d = {'id': s.id, 'hanzi': s.hanzi, 'en': s.en, 'tokens': toks, 'level': s.level, 'source': 'tatoeba',
         'sourceRef': str(s.tid)}
    if s.converted:
        d['converted'] = True
    d['audio'] = s.audio
    return d


def write_pack(words, sentences, chars, counts_levels, n_audio, R, placement=None):
    OUT.mkdir(parents=True, exist_ok=True)
    payload = {'words': dumps(words), 'sentences': dumps(sentences), 'chars': dumps(chars)}
    if placement is not None:
        payload['placement'] = dumps(placement)
    digest = hashlib.sha1(''.join(payload.values()).encode()).hexdigest()
    old = None
    mf = OUT / 'manifest.json'
    if mf.exists():
        try:
            old = json.loads(mf.read_text(encoding='utf-8'))
        except json.JSONDecodeError:
            old = None
    today = dt.date.today().strftime('%Y.%m.%d')
    version, built = None, None
    if old and old.get('version', '').count('-') == 1 and old['version'] != 'fixture':
        same = set(old['files']) == set(payload) and all(
            (OUT / old['files'][k]).exists() and (OUT / old['files'][k]).read_text(encoding='utf-8') == payload[k]
            for k in payload)
        if same and old['counts'].get('audio') == n_audio:
            version, built = old['version'], old['built']
        elif old['version'].startswith(today + '-'):
            version = f"{today}-{int(old['version'].split('-')[1]) + 1}"
    if version is None:
        version = f'{today}-1'
    if built is None:
        built = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')
    files = {k: f'{k}.{version}.json' for k in payload}
    for k, name in files.items():
        p = OUT / name
        if not p.exists() or p.read_text(encoding='utf-8') != payload[k]:
            p.write_text(payload[k], encoding='utf-8')
    manifest = {'version': version, 'built': built,
                'levels': [{'index': i, 'name': LEVEL_NAMES[i], 'nameZh': LEVEL_NAMES_ZH[i], 'words': counts_levels[i]}
                           for i in range(7)],
                'counts': {'words': len(words), 'sentences': len(sentences), 'chars': len(chars), 'audio': n_audio},
                'files': files, 'audioBase': '/content/audio/'}
    mtxt = json.dumps(manifest, ensure_ascii=False, indent=1) + '\n'
    if not mf.exists() or mf.read_text(encoding='utf-8') != mtxt:
        mf.write_text(mtxt, encoding='utf-8')
    # remove old versions and the fixture copies (never touches web/src/fixtures)
    keep = set(files.values()) | {'manifest.json'}
    for p in OUT.glob('*.json'):
        if p.name not in keep:
            p.unlink()
    R['version'] = version
    R['digest'] = digest
    return manifest


# ───────────────────────────── report ─────────────────────────────

def dir_size(p: Path) -> tuple[int, int]:
    n = s = 0
    for f in p.rglob('*'):
        if f.is_file():
            n += 1
            s += f.stat().st_size
    return n, s


def mb(x: int) -> str:
    return f'{x / 1e6:.1f} MB'


def write_report(entries, words, sentences, chars, manifest, R):
    L = []
    w = L.append
    w('# 點點 content pack · build report\n')
    w(f"Generated by `uv run build.py` · pack version **{manifest['version']}** · built {manifest['built']}\n")
    w('## Words per level\n')
    w('| Level | Words | with meaning | CCCC | CEDICT | manual | none | audio | ≥ 2 sentences | 0 sentences |')
    w('|---|---|---|---|---|---|---|---|---|---|')
    for i in range(7):
        es = [e for e in entries if e.level == i]
        c = collections.Counter(e.meaning_source for e in es)
        w(f"| {i} {LEVEL_NAMES[i]} {LEVEL_NAMES_ZH[i]} | {len(es)} | {sum(1 for e in es if e.meanings)} | {c['cccc']} | {c['cedict']} | {c['manual']} | {c['none']} | "
          f"{sum(1 for e in es if e.audio)} | {sum(1 for e in es if len(e.sentences) >= 2)} ({100 * sum(1 for e in es if len(e.sentences) >= 2) / max(1, len(es)):.0f}%) | {sum(1 for e in es if not e.sentences)} |")
    w(f"| **all** | **{len(entries)}** | {sum(1 for e in entries if e.meanings)} | | | | | {sum(1 for e in entries if e.audio)} | {sum(1 for e in entries if len(e.sentences) >= 2)} | {sum(1 for e in entries if not e.sentences)} |\n")
    w(f"Source rows: {R['raw_rows']} (7 level sheets, {R['raw_pos']} distinct raw POS strings). "
      f"Merged {R['merged']} rows with the same headword and reading (lowest level kept, POS united). "
      f"Parse failures: {len(R['parse_failures'])}.\n")
    for row, err in R['parse_failures']:
        w(f'- ✗ {row.raw_hz} {row.raw_py}: {err}')
    w('\n## Meanings\n')
    ms = R['meaning_stats']
    w(f"CCCC {ms['cccc']} · CC-CEDICT (reading matches TOCFL) {ms['cedict']} · CC-CEDICT (only another reading exists, non-homograph) "
      f"{ms['cedict-other-reading']} · CC-CEDICT via the Simplified form (Taiwan variant spelling) {ms['cedict (variant)']} · manual {ms['manual']} · **none {ms['none']}**. CCCC rows read: {R['cccc_rows']}.\n")
    if R['meaning_loose']:
        w('<details><summary>Meanings taken from a CEDICT entry with a different reading (TOCFL reading kept)</summary>\n')
        for e, sy in R['meaning_loose']:
            w(f'- {e.hanzi} {e.pinyin} (CEDICT [{sy}]): {"; ".join(e.meanings)}')
        w('\n</details>\n')
    none = [e for e in entries if not e.meanings]
    if none:
        w(f'Words without a meaning ({len(none)}):\n')
        w(', '.join(f'{e.hanzi} {e.pinyin} (L{e.level})' for e in none) + '\n')
    w('## Readings\n')
    w('TOCFL pinyin is the authority. Cleaning applied: breve → caron, U+200B / U+F8F8 removed, \u0251 → a, NFC, '
      'slash variants and optional parentheses split into forms, zhuyin hints applied. Display pinyin adds the '
      "standard apostrophe before a/e/o syllables (TOCFL writes ŏuér → ǒu'ér).\n")
    w(f"Changes ({len(R['reading_changes'])}):\n")
    for hz, old, new, why in R['reading_changes']:
        w(f'- {hz}: {old} → {new} — {why}')
    w(f"\nZhuyin hints read: {len(R['hints'])}. MOE cross-check (informational): {len(R['moe_diff'])} list words whose TOCFL reading "
      'is not among the MOE readings for that headword (TOCFL kept):\n')
    w('<details><summary>show</summary>\n')
    for e, moe in R['moe_diff']:
        w(f"- {e.hanzi} TOCFL {e.pinyin} · MOE {' / '.join(moe)}")
    w('\n</details>\n')
    w(f"Zhuyin conversion checked against MOE bopomofo: {R['zy_check'][0]} syllables, {R['zy_check'][1]} mismatches.\n")
    if R['zy_check'][2]:
        w('Mismatches (sample): ' + ', '.join(R['zy_check'][2][:20]) + '\n')
    w('## Homographs (different readings → separate words with senseNote)\n')
    for h, g in sorted(R['homographs'].items(), key=lambda x: min(e.level for e in x[1])):
        w(f"- {h}: " + ' · '.join(f"{e.id} {e.pinyin} L{e.level} {'/'.join(e.pos)} ({e.meanings[0] if e.meanings else '–'})" for e in g))
    w('\n## Neutral-tone variants merged (same word written with and without a neutral tone)\n')
    for hz, py, lv, into in R['neutral_merges']:
        w(f'- {hz} {py} ({lv}) → merged into {hz} {into}')
    w('\n## Same reading, merged across levels\n')
    w('<details><summary>show</summary>\n')
    for hz, py, lv in R['merged_examples']:
        w(f"- {hz} {py}: {'; '.join(lv)}")
    w('\n</details>\n')
    w('## Mainland terms (兩岸常用詞語差異表)\n')
    w(f"{len(R['mainland_pairs'])} Taiwan words get `mainland`. Sentences are rejected when they use one of these "
      f"{len(R['mainland_terms'])} mainland terms (multi-character, not themselves TOCFL words): "
      + '、'.join(sorted(R['mainland_terms'])) + '\n')
    w('## Sentences\n')
    w(f"Tatoeba cmn sentences: {R['tatoeba_cmn']} → valid after conversion and checks: {R['sent_valid']} → listed under words: {len(sentences)} "
      f"({sum(1 for s in sentences if s.get('converted'))} converted from Simplified with OpenCC s2twp).\n")
    w('| Rejected (whole sentence) | count |\n|---|---|')
    for k, v in R['sent_rejected'].most_common():
        w(f'| {k} | {v} |')
    w('\nPer-word rule: a sentence is listed under a word only when its level ≤ word level + 1. A Han word outside the list counts as '
      f'(highest first-level of its characters) + 2, capped at {LEVEL_NONLIST}; names from CC-CEDICT do not raise the level. '
      'OpenCC s2twp is applied to every sentence (Taiwan characters and phrasing); TOCFL words it would rewrite are protected: '
      + '、'.join(R['protect']) + '.\n')
    w('| Level | words | ≥ 2 sentences | 1 | 0 | avg listed |\n|---|---|---|---|---|---|')
    for i in range(7):
        es = [e for e in entries if e.level == i]
        w(f"| {LEVEL_NAMES[i]} | {len(es)} | {sum(1 for e in es if len(e.sentences) >= 2)} | {sum(1 for e in es if len(e.sentences) == 1)} | "
          f"{sum(1 for e in es if not e.sentences)} | {sum(len(e.sentences) for e in es) / max(1, len(es)):.1f} |")
    w(f"\nListed sentences with a reading chosen by heuristic (uncertain): {R['sent_uncertain']}. "
      "Most frequent uncertain tokens over all valid sentences: " + ', '.join(f'{k} ×{v}' for k, v in UNCERTAIN.most_common(25)) + '\n')
    w('Words of Novice 1 – Level 2 with fewer than 2 sentences:\n')
    for i in range(4):
        few = [e for e in entries if e.level == i and len(e.sentences) < 2]
        w(f"- **{LEVEL_NAMES[i]}** ({len(few)}): " + '、'.join(f'{e.hanzi}({len(e.sentences)})' for e in few))
    w('\n## Characters\n')
    w(f"{len(chars)} characters. Missing in Make Me a Hanzi: {''.join(R['chars_missing_mmah']) or 'none'}. "
      f"With stroke count (Unihan kTotalStrokes, Traditional value): {sum(1 for c in chars if 'strokes' in c)}.\n")
    cm_n, cm_all, cm_missing = R['chars_meanings']
    w(f"Character meanings (CC-CEDICT single-character entries, TOCFL reading first, ≤ {CHAR_MEANINGS}): "
      f"{cm_n} of {cm_all} ({100 * cm_n / max(1, cm_all):.1f}%). Without: {''.join(cm_missing) or 'none'}.\n")
    w('## Audio (macOS voice Meijia, mono AAC 22.05 kHz; words 32 kb/s, sentences 24 kb/s)\n')
    na, sa = dir_size(OUT / 'audio')
    wa = sum(1 for e in entries if e.audio)
    sa_n = sum(1 for s in sentences if s['audio'])
    w(f"Word files: {wa} · sentence files: {sa_n} · audio total {mb(sa)} in {na} files. Generated this run: {R['audio_generated']}.\n")
    if R['audio_durations']:
        d = sorted(R['audio_durations'])
        w(f"Durations this run: min {d[0]:.2f}s · median {d[len(d) // 2]:.2f}s · max {d[-1]:.2f}s.\n")
    w(f"Single-character homographs synthesized through a common character that has only that reading ({len(R['audio_homophone'])}), so Meijia cannot pick the wrong reading:\n")
    w(', '.join(f'{e.hanzi} {e.pinyin} ← {h}' for e, h in R['audio_homophone']) + '\n')
    w(f"`audio: false` (device voice) for {len(R['audio_no_poly'])} single-character homographs with a neutral tone or no such character: "
      + ', '.join(f'{e.hanzi} {e.pinyin} ({why})' for e, why in R['audio_no_poly']) + '\n')
    if R.get('audio_verified'):
        n_chk, bad = R['audio_verified']
        w(f'Listen-check (decoded every file, duration and RMS): {n_chk} files checked, {len(bad)} silent or too short and regenerated'
          + (': ' + ', '.join(f'{k} {t} ({why})' for k, t, why in bad[:40]) if bad else '') + '.\n')
    w(f"Flagged files ({len(R['audio_flagged'])}):\n")
    for k, t, why in R['audio_flagged']:
        w(f'- {k} {t}: {why}')
    if R.get('pseudo_counts'):
        w('\n## Level-test pseudowords\n')
        w('`placement.<version>.json`: per level, Han strings recombined from characters of that level\'s words '
          '(first + last position, three-character ones also a middle character), rejected when any 2+ character piece is '
          'a list word/form, a CC-CEDICT or MOE headword, or appears in any validated sentence; Simplified-only characters '
          'excluded. Counts: ' + ' · '.join(f'{LEVEL_NAMES[lv]} {n}' for lv, n in R['pseudo_counts'].items()) + '.\n')
    if R.get('s2t_count'):
        w(f"`s2t`: {R['s2t_count']} Simplified characters mapped to the Traditional characters of the pack's sentences and words "
          '(OpenCC t2s per character, reversed), so typed level-test answers from a Simplified keyboard still score.\n')
    w('\n## Pack size\n')
    n, s = dir_size(OUT)
    w(f"`web/public/content`: **{mb(s)} in {n} files** (limits: 100 MB, 12,000 files).\n")
    for f in sorted(OUT.glob('*.json')):
        w(f'- {f.name}: {f.stat().st_size / 1e6:.2f} MB')
    w('\n## Sources\n')
    w('| Source | File | Date | Licence |\n|---|---|---|---|')
    w(f'| TOCFL 華語八千詞表 2.0 | {TOCFL_XLSX.name} | 2024-09-23 | © 國家華語測驗推動工作委員會 |')
    w(f'| CCCC 華語分級詞表 (English) | {CCCC_XLS.name} | local copy | © 國家華語測驗推動工作委員會 |')
    for k, (fn, url) in SOURCES.items():
        p = SRC / fn
        date = R['source_dates'].get(k) or (dt.datetime.fromtimestamp(p.stat().st_mtime).strftime('%Y-%m-%d') + ' (downloaded)' if p.exists() else '–')
        lic = {'cedict': 'CC BY-SA 4.0', 'moedict': 'CC BY-ND 3.0 TW (MOE)', 'mmah': 'LGPL / Arphic PL',
               'unihan': 'Unicode licence'}.get(k, 'CC BY 2.0 FR (Tatoeba)')
        w(f'| {k} | [{fn}]({url}) | {date} | {lic} |')
    w(f"| OpenCC | python package `opencc` {R['opencc_version']} (s2twp, t2tw, t2s, s2t) | | Apache 2.0 |")
    w('\n## Known limitations\n')
    for x in [
        '一/不 tone sandhi is not applied: readings are citation tones as TOCFL writes them (yī, bù). Neutral tones follow TOCFL (e.g. 衣服 yīfú).',
        'Sentence readings for single-character homographs (得, 還, 長, 地, 種 …) are chosen by small context rules; tokens without a rule fall back to the lowest-level sense and are counted as "uncertain" (ranked last).',
        'Non-list Han text gets its reading from MOE; when MOE has several readings, CC-CEDICT only chooses among them. Erhua 兒 is shown as its own syllable "r" (tone 5, zhuyin ˙ㄦ).',
        'Tokenization is dictionary-based (list words, then MOE/CC-CEDICT words); a few compound boundaries may be off.',
        'Meijia audio for multi-character words and sentences is not checked by ear; Taiwan readings such as 垃圾 lèsè depend on the voice.',
        'Words with several forms whose readings differ (餐廳/飯館, 照片/相片) keep the first form as headword; the others are in `forms` only.',
        'Tatoeba English is the linked translation with the lowest id; it may be loose.',
    ]:
        w(f'- {x}')
    REPORT.write_text('\n'.join(L) + '\n', encoding='utf-8')


# ───────────────────────────── main ─────────────────────────────

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--no-audio', action='store_true', help='do not generate audio (existing files are still used)')
    ap.add_argument('--fetch', action='store_true', help='(re)download every source into sources/ first')
    ap.add_argument('--verify-audio', action='store_true', help='decode every audio file, regenerate silent/short ones')
    args = ap.parse_args(argv)
    if args.fetch:
        fetch_sources()
    import opencc
    R: dict = {'source_dates': {}}
    R['opencc_version'] = getattr(opencc, '__version__', '?')
    Ctx.t2s = opencc.OpenCC('t2s')
    Ctx.s2t = opencc.OpenCC('s2t')
    Ctx.s2twp = opencc.OpenCC('s2twp')
    Ctx.t2tw = opencc.OpenCC('t2tw')
    manual = load_manual()

    print('loading MOE, CC-CEDICT …', flush=True)
    Ctx.moe_words, Ctx.moe_char_defs, R['moe_bad'] = load_moe()
    Ctx.cedict, R['source_dates']['cedict'] = load_cedict()
    bases = collections.defaultdict(set)
    for c, rs in Ctx.moe_char_defs.items():
        for b, t in rs:
            bases[c].add(b)
    for t, lst in Ctx.cedict.items():
        if len(t) == 1:
            for sy, *_ in lst:
                if sy and re.fullmatch(r'[a-zv]+[1-5]', sy[0]):
                    bases[t].add(from_num(sy[0])[0])
    Ctx.char_bases = bases
    for k in SOURCES:
        p = SRC / SOURCES[k][0]
        R['source_dates'].setdefault(k, dt.datetime.fromtimestamp(p.stat().st_mtime, dt.timezone.utc).strftime('%Y-%m-%d'))

    print('parsing TOCFL …', flush=True)
    rows, mainland_rows = parse_tocfl(manual, R)
    entries = merge_rows(rows, R)
    # 台/臺 are both standard in Taiwan; OpenCC writes 臺. Accept the other spelling as a form.
    surfaces = {f for e in entries for f in [e.hanzi, *e.forms]}
    R['tai_forms'] = 0
    for e in entries:
        for f, al in [(e.hanzi, e.syls), *list(e.forms.items())]:
            if '台' in f or '臺' in f:
                v = f.translate(str.maketrans('台臺', '臺台'))
                if v not in surfaces:
                    e.forms[v] = al
                    surfaces.add(v)
                    R['tai_forms'] += 1
    Ctx.tocfl_chars = {c for e in entries for f in [e.hanzi, *e.forms] for c in f}
    lcr: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    for e in entries:
        for c, (b, t) in zip(e.hanzi, e.syls):
            if is_han(c) and b and b != 'r' and t != 5:
                lcr[c][(b, t)] += 1
    Ctx.list_char_readings = dict(lcr)
    for e in entries:
        for c in e.hanzi:
            if is_han(c):
                Ctx.char_level[c] = min(Ctx.char_level.get(c, 9), e.level)

    ids = Ids(IDS_TSV)
    for e in entries:
        e.id = ids.get('w', word_key(e))

    print('meanings …', flush=True)
    assign_meanings(entries, manual, R)
    for h, g in R['homographs'].items():
        for e in g:
            e.sense_note = f"{e.pinyin} · {e.meanings[0] if e.meanings else '/'.join(e.pos)}"
    # mainland
    by_hz = collections.defaultdict(list)
    for e in entries:
        for f in [e.hanzi, *e.forms]:
            by_hz[f].append(e)
    list_surfaces = set(by_hz)
    pairs = []
    for tw, moe_terms, hsk in mainland_rows:
        others = [t for t in hsk + moe_terms if t != tw]
        targets = by_hz.get(tw, [])
        if others and targets:
            for e in targets:
                if e.mainland is None:
                    e.mainland = others[0]
            pairs.append((tw, others[0]))
    mterms = mainland_terms(mainland_rows, list_surfaces)
    R['mainland_pairs'] = pairs
    R['mainland_terms'] = mterms

    # MOE cross-check (informational) + zhuyin check
    diffs = []
    for e in entries:
        rs = Ctx.moe_words.get(e.hanzi)
        if rs and [(b, t) for b, t in e.syls] not in [list(r) for r in rs]:
            diffs.append((e, [display_pinyin(r, False) for r in rs]))
    R['moe_diff'] = diffs
    zy_n, zy_bad = 0, []
    data = json.load(lzma.open(src('moedict')))
    for ent in data:
        t = ent.get('title', '')
        if len(t) != 1 or not is_han(t):
            continue
        for h in ent.get('heteronyms', []):
            py, bo = clean(h.get('pinyin', '')), clean(h.get('bopomofo', ''))
            if not py or not bo or ' ' in py or '（' in bo:
                continue
            v = valid_piece(py)
            if not v or v[2]:
                continue
            zy_n += 1
            try:
                z = zhuyin(v[0].lower(), v[1])
            except ValueError:
                z = '?'
            if z != bo:
                zy_bad.append(f'{t} {py} {bo}≠{z}')
    R['zy_check'] = (zy_n, len(zy_bad), zy_bad)
    del data

    build_protect(entries, R)
    print('sentences …', flush=True)
    lex, sents = build_sentences(entries, mterms, R)
    chosen = select_sentences(entries, sents, R)
    # sentence ids in word order (stable via ids.tsv)
    sid = {}
    for e in entries:
        for h in e.sentences:
            if h not in sid:
                sid[h] = ids.get('s', h)
    ids.save()
    chosen_list = sorted(chosen.values(), key=lambda s: sid[s.hanzi])
    audio_sents = set()
    for e in entries:
        if e.level <= AUDIO_MAX_LEVEL:
            audio_sents.update(e.sentences)
    for s in chosen_list:
        s.id = sid[s.hanzi]
        s.audio = s.hanzi in audio_sents  # wanted; confirmed by make_audio
    R['sent_uncertain'] = sum(1 for s in chosen_list if s.n_uncertain)

    print('characters …', flush=True)
    chars = build_chars(entries, R)

    print('audio …', flush=True)
    make_audio(entries, chosen_list, not args.no_audio, R, verify=args.verify_audio)

    words = [word_json(e, sid) for e in entries]
    sentences = [sentence_json(s, entries) for s in chosen_list]
    n_audio = sum(1 for e in entries if e.audio) + sum(1 for s in chosen_list if s.audio)
    levels = [sum(1 for e in entries if e.level == i) for i in range(7)]
    print('placement bank …', flush=True)
    placement = build_placement(entries, sents, R, [s['hanzi'] for s in sentences])
    manifest = write_pack(words, sentences, chars, levels, n_audio, R, placement)
    write_report(entries, words, sentences, chars, manifest, R)
    n, s = dir_size(OUT)
    print(f"done: {len(words)} words, {len(sentences)} sentences, {len(chars)} chars, {n_audio} audio · "
          f"version {manifest['version']} · {mb(s)} in {n} files")
    if s > 100e6 or n > 12000:
        print('WARNING: pack exceeds 100 MB or 12,000 files — see report.md')
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
