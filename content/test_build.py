"""Checks on the built content pack (run `uv run build.py` first, then `uv run pytest`).

Mirrors CONTRACTS.md §1 and web/src/engine/types.ts §1 (Manifest, Word, Sentence, Token, CharInfo).
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata

import pytest

import build

OUT = build.OUT


# ───────────────────────────── fixtures ─────────────────────────────

@pytest.fixture(scope='session')
def pack():
    manifest = json.loads((OUT / 'manifest.json').read_text(encoding='utf-8'))
    load = lambda k: json.loads((OUT / manifest['files'][k]).read_text(encoding='utf-8'))  # noqa: E731
    return {'manifest': manifest, 'words': load('words'), 'sentences': load('sentences'), 'chars': load('chars'),
            'placement': load('placement')}


@pytest.fixture(scope='session')
def words(pack):
    return pack['words']


@pytest.fixture(scope='session')
def sentences(pack):
    return pack['sentences']


@pytest.fixture(scope='session')
def by_id(words):
    return {w['id']: w for w in words}


def han(c: str) -> bool:
    return build.is_han(c)


# ───────────────────────────── JSON shape (types.ts) ─────────────────────────────

def check_keys(obj: dict, required: dict, optional: dict, where: str):
    missing = set(required) - set(obj)
    extra = set(obj) - set(required) - set(optional)
    assert not missing, f'{where}: missing {missing}'
    assert not extra, f'{where}: unexpected keys {extra}'
    for k, v in obj.items():
        kinds = (required | optional)[k]
        assert isinstance(v, kinds) and not (isinstance(v, bool) and bool not in (kinds if isinstance(kinds, tuple) else (kinds,))), \
            f'{where}: {k}={v!r} is not {kinds}'


def test_manifest_shape(pack):
    m = pack['manifest']
    check_keys(m, {'version': str, 'built': str, 'levels': list, 'counts': dict, 'files': dict, 'audioBase': str}, {}, 'manifest')
    assert re.fullmatch(r'\d{4}\.\d{2}\.\d{2}-\d+', m['version'])
    assert re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z', m['built'])
    assert [lv['index'] for lv in m['levels']] == list(range(7))
    for i, lv in enumerate(m['levels']):
        check_keys(lv, {'index': int, 'name': str, 'nameZh': str, 'words': int}, {}, f'level {i}')
        assert lv['name'] == build.LEVEL_NAMES[i] and lv['nameZh'] == build.LEVEL_NAMES_ZH[i]
        assert lv['words'] == sum(1 for w in pack['words'] if w['level'] == i)
    check_keys(m['counts'], {'words': int, 'sentences': int, 'chars': int, 'audio': int}, {}, 'counts')
    assert m['counts']['words'] == len(pack['words'])
    assert m['counts']['sentences'] == len(pack['sentences'])
    assert m['counts']['chars'] == len(pack['chars'])
    assert m['counts']['audio'] == sum(w['audio'] for w in pack['words']) + sum(s['audio'] for s in pack['sentences'])
    check_keys(m['files'], {'words': str, 'sentences': str, 'chars': str, 'placement': str}, {}, 'files')
    for k, f in m['files'].items():
        assert f == f"{k}.{m['version']}.json" and (OUT / f).exists()
    assert m['audioBase'] == '/content/audio/'


def test_word_shape(words):
    req = {'id': str, 'hanzi': str, 'forms': list, 'pinyin': str, 'syl': list, 'tones': list, 'zhuyin': list,
           'level': int, 'pos': str, 'topic': (str, type(None)), 'meanings': list, 'meaningSource': str, 'audio': bool,
           'sentences': list}
    opt = {'senseNote': str, 'mainland': str, 'proper': bool}
    for w in words:
        check_keys(w, req, opt, w['id'])
        assert re.fullmatch(r'w\d{5}', w['id'])
        assert 0 <= w['level'] <= 6
        assert w['meaningSource'] in ('cccc', 'cedict', 'manual', 'none')
        assert (w['meaningSource'] == 'none') == (not w['meanings'])
        assert len(w['meanings']) <= 4 and all(isinstance(g, str) and g for g in w['meanings'])
        assert all(isinstance(f, str) and f and f != w['hanzi'] for f in w['forms'])
        assert len(w['sentences']) <= build.MAX_SENTENCES_PER_WORD
        assert w['pos']
        if w['level'] > 3:
            assert w['topic'] is None
        if 'proper' in w:
            assert w['proper'] is True and w['pinyin'][:1].isupper()


def test_sentence_shape(sentences):
    req = {'id': str, 'hanzi': str, 'en': str, 'tokens': list, 'level': int, 'source': str, 'audio': bool}
    opt = {'sourceRef': str, 'converted': bool}
    for s in sentences:
        check_keys(s, req, opt, s['id'])
        assert re.fullmatch(r's\d{6}', s['id'])
        assert s['source'] in ('tatoeba', 'manual')
        if s['source'] == 'tatoeba':
            assert s['sourceRef'].isdigit()
        assert s['en'].strip()
        for t in s['tokens']:
            check_keys(t, {'t': str}, {'w': str, 'syl': list, 'tones': list}, s['id'] + ' token')
            assert ('syl' in t) == ('tones' in t)


def test_char_shape(pack):
    for c in pack['chars']:
        check_keys(c, {'c': str, 'syl': list, 'firstLevel': int},
                   {'radical': str, 'parts': list, 'strokes': int, 'strokeData': bool, 'twOrderDiffers': bool,
                    'meanings': list}, c['c'])
        assert len(c['c']) == 1 and han(c['c'])
        assert c['syl'], c
        if 'meanings' in c:
            assert 1 <= len(c['meanings']) <= 3 and all(isinstance(m, str) and m.strip() for m in c['meanings']), c


def test_char_meanings_coverage(pack):
    """Hover bubble (CONTRACTS §8): nearly every character has a meaning; common ones are clean."""
    chars = {c['c']: c for c in pack['chars']}
    have = sum(1 for c in chars.values() if c.get('meanings'))
    assert have / len(chars) >= 0.97, f'{have}/{len(chars)}'
    for c in chars.values():
        for m in c.get('meanings', []):
            assert not m.lower().startswith(('variant of', 'cl:', 'see ', 'used in')), (c['c'], m)
            assert 'Taiwan pr' not in m and '[' not in m, (c['c'], m)
    assert 'tea' in chars['茶']['meanings']
    assert chars['我']['meanings'][0] == 'I'
    assert 'and' in chars['和']['meanings']          # hé 'and', not the mahjong/huo senses
    assert chars['是']['meanings'][0] == 'to be'
    assert all('surname' not in m for m in chars['王']['meanings'])


def test_char_meanings_rule():
    ced = {
        '好': [(('hao3',), ['good', 'appropriate'], False, None), (('hao4',), ['to be fond of'], False, None)],
        '和': [(('He2',), ['surname He'], True, None),
               (('he2',), ['(joining two nouns) and; together with (Taiwan pr. [han4])', '(math.) sum'], False, None),
               (('huo4',), ['to mix together'], False, None)],
        '垃': [(('la1',), ['used in 垃圾[la1 ji1]', 'Taiwan pr. [le4]'], False, ('le4',))],
        '智': [(('zhi4',), ['(literary) wise; wisdom'], False, None)],
        '第': [(('di4',), ['(prefix indicating ordinal number, as in 第六[di4 liu4] "sixth")', '(old) residence of a high official'], False, None)],
        '些': [(('xie1',), ['classifier indicating a small amount or small number greater than 1: some, a few, several'], False, None)],
        '姓': [(('Xing4',), ['surname Xing'], True, None)],
        '咱': [(('zan2',), ['variant of 喒[zan2]'], False, None)],
        '喒': [(('zan2',), ['we (including the listener)'], False, None)],
    }
    cm = build.char_meanings
    assert cm('好', ['hào'], ced) == ['to be fond of']             # the TOCFL reading wins
    assert cm('好', ['hǎo', 'hào'], ced) == ['good', 'appropriate']
    assert cm('和', ['hé'], ced) == ['and', 'together with', 'sum']
    assert cm('垃', ['lè'], ced, word_gloss=lambda c, w: (w, 'garbage') if w else None) == ['in 垃圾 (garbage)']
    assert cm('智', ['zhì'], ced) == ['wise', 'wisdom']               # literary senses when nothing else
    assert cm('第', ['dì'], ced) == ['prefix indicating ordinal number']
    assert cm('些', ['xiē'], ced) == ['some', 'a few', 'several']
    assert cm('姓', ['xìng'], ced) == ['surname Xing']               # surname only when nothing else
    assert cm('咱', ['zán'], ced) == ['we']  # variant → the other character
    assert cm('無', ['wú'], ced) == []


def test_json_is_compact(pack):
    for k, f in pack['manifest']['files'].items():
        txt = (OUT / f).read_text(encoding='utf-8')
        assert '\n' not in txt and ', ' not in txt[:2000] and '": ' not in txt[:2000], f'{f} is not compact'


# ───────────────────────────── readings ─────────────────────────────

def test_zero_unparsed_pinyin(words):
    """Every word's display pinyin re-parses into exactly its per-character syllables."""
    bad = []
    for w in words:
        al = build.align(w['hanzi'], w['pinyin'].lower())
        got = [build.mark(b.lower(), t) for b, t in al] if al else None
        if got != w['syl']:
            bad.append((w['hanzi'], w['pinyin'], w['syl'], got))
    assert not bad, bad[:10]


def test_tone_round_trip(words, sentences):
    """tone mark → number → tone mark is the identity for every syllable."""
    sylls = {s for w in words for s in w['syl']}
    sylls |= {s for x in sentences for t in x['tokens'] for s in t.get('syl', [])}
    for s in sylls:
        if not s:
            continue
        base, tone = build.split_tone(s)
        assert build.mark(*build.from_num(build.num(base, tone))) == s, s
        assert base.lower() in build.SYLLABLES or base == 'r', s


def check_aligned(text: str, syl: list, tones: list, where: str, zhuyin: list | None = None):
    cps = list(text)
    assert len(syl) == len(cps) == len(tones), f'{where}: lengths {len(cps)}/{len(syl)}/{len(tones)}'
    if zhuyin is not None:
        assert len(zhuyin) == len(cps), where
    for i, (c, s, t) in enumerate(zip(cps, syl, tones)):
        if not han(c):
            assert s == '' and t == 0, f'{where}: non-Han {c!r} → {s!r}/{t}'
            if zhuyin is not None:
                assert zhuyin[i] == '', where
            continue
        assert s and t in (1, 2, 3, 4, 5), f'{where}: {c} → {s!r}/{t}'
        if s == 'r':
            assert c == '兒' and t == 5 and i > 0, f'{where}: erhua'
        base, tone = build.split_tone(s)
        assert tone == t, f'{where}: {c} {s} has tone {tone}, tones says {t}'
        assert s == unicodedata.normalize('NFC', s) and s == s.lower(), where
        if zhuyin is not None:
            z = zhuyin[i]
            assert z == build.zhuyin(base, tone), f'{where}: zhuyin {z} for {s}'
            assert z.startswith('˙') == (t == 5), f'{where}: neutral tone must start with ˙ ({z})'


def test_word_alignment(words):
    for w in words:
        check_aligned(w['hanzi'], w['syl'], w['tones'], w['id'] + ' ' + w['hanzi'], w['zhuyin'])
        assert ''.join(s for s in w['syl']).lower() in w['pinyin'].lower().replace("'", '')


def test_token_alignment(sentences, by_id):
    for s in sentences:
        assert ''.join(t['t'] for t in s['tokens']) == s['hanzi'], s['id']
        for t in s['tokens']:
            where = f"{s['id']} {t['t']}"
            if any(han(c) for c in t['t']):
                assert 'syl' in t, f'{where}: Han token without reading'
                check_aligned(t['t'], t['syl'], t['tones'], where)
            else:
                assert 'syl' not in t and 'w' not in t, where
            if 'w' in t:
                w = by_id[t['w']]
                assert t['t'] == w['hanzi'] or t['t'] in w['forms'], f'{where}: not a form of {w["hanzi"]}'
                if t['t'] == w['hanzi']:
                    assert t['syl'] == w['syl'], f'{where}: reading differs from the word'


# ───────────────────────────── content rules ─────────────────────────────

def test_levels_0_to_3_have_meanings(words):
    # Known exceptions (with reasons) would go here; currently none.
    known: dict[str, str] = {}
    missing = [w['hanzi'] for w in words if w['level'] <= 3 and not w['meanings'] and w['hanzi'] not in known]
    assert not missing, missing


def test_no_simplified_characters(pack):
    surfaces = {c for w in pack['words'] for f in [w['hanzi'], *w['forms']] for c in f}
    simp = build.simplified_only_chars(surfaces)
    texts = []
    for w in pack['words']:
        texts += [w['hanzi'], *w['forms'], *w['meanings'], w.get('senseNote', ''), w['topic'] or '']
    for s in pack['sentences']:
        texts += [s['hanzi'], *(t['t'] for t in s['tokens'])]
    texts += [c['c'] for c in pack['chars']]
    # chars[].parts / radical are Make Me a Hanzi structural components (广, 虫, 儿 as radicals), not text.
    bad = sorted({c for x in texts for c in x if c in simp})
    assert not bad, bad


def test_no_mainland_terms_in_sentences(pack):
    surfaces = {f for w in pack['words'] for f in [w['hanzi'], *w['forms']]}
    terms = build.mainland_terms(build.read_mainland_sheet(), surfaces)
    assert terms
    for s in pack['sentences']:
        spans, i = [], 0
        for t in s['tokens']:  # list-word tokens may contain a term (摩托 inside 摩托車)
            if 'w' in t:
                spans.append((i, i + len(t['t'])))
            i += len(t['t'])
        for term in terms:
            for m in re.finditer(re.escape(term), s['hanzi']):
                inside = any(a <= m.start() and m.end() <= b and (b - a) > len(term) for a, b in spans)
                assert inside, f"{s['id']} {s['hanzi']} uses mainland term {term}"


def test_sentences_listed_correctly(words, sentences, by_id):
    sid = {s['id']: s for s in sentences}
    listed = set()
    for w in words:
        assert len(set(w['sentences'])) == len(w['sentences']), w['hanzi']
        for x in w['sentences']:
            s = sid[x]
            listed.add(x)
            assert any(t.get('w') == w['id'] for t in s['tokens']), f"{w['hanzi']} not in {s['hanzi']}"
            assert s['level'] <= w['level'] + 1, f"{s['hanzi']} level {s['level']} under {w['hanzi']} L{w['level']}"
    assert listed == set(sid), 'every sentence in the pack is listed under some word'


def test_coverage_levels_0_to_3(words):
    """Target ≥ 2 sentences for Novice 1 – Level 2; we require ≥ 85% per level (gaps are listed in report.md)."""
    for lv in range(4):
        ws = [w for w in words if w['level'] == lv]
        ok = sum(1 for w in ws if len(w['sentences']) >= 2)
        assert ok / len(ws) >= 0.85, (lv, ok, len(ws))


def test_homographs_have_sense_notes(words):
    by = {}
    for w in words:
        by.setdefault(w['hanzi'], []).append(w)
    for h, g in by.items():
        if len(g) > 1:
            assert len({tuple(w['syl']) for w in g}) == len(g), f'{h}: same reading twice'
            assert all('senseNote' in w for w in g), h


# ───────────────────────────── ids ─────────────────────────────

def read_registry():
    rows = []
    for line in build.IDS_TSV.read_text(encoding='utf-8').splitlines():
        if line and not line.startswith('#'):
            rows.append(line.split('\t'))
    return rows


def test_ids_unique_and_registered(words, sentences):
    rows = read_registry()
    keys = [(k, key) for k, key, _ in rows]
    ids = [i for *_, i in rows]
    assert len(keys) == len(set(keys)), 'duplicate keys in ids.tsv'
    assert len(ids) == len(set(ids)), 'duplicate ids in ids.tsv'
    reg = {i: (k, key) for k, key, i in rows}
    assert len({w['id'] for w in words}) == len(words)
    assert len({s['id'] for s in sentences}) == len(sentences)
    for w in words:
        k, key = reg[w['id']]
        hz, numbered, _pos = key.split('|')
        assert k == 'w' and hz == w['hanzi']
        assert numbered == ''.join(build.num(*build.split_tone(s)) if s else c for s, c in zip(w['syl'], w['hanzi']))
    for s in sentences:
        assert reg[s['id']] == ('s', s['hanzi'])


def test_id_registry_is_append_only():
    ids = build.Ids(build.IDS_TSV)
    before = dict(ids.map)
    for (kind, key), i in before.items():
        assert ids.get(kind, key) == i
    assert not ids.new
    n = ids.next['w']
    assert ids.get('w', '__probe__|x1|N') == f'w{n:05d}'  # new keys get the next number, nothing is reused


def digest_pack() -> str:
    h = hashlib.sha1()
    for p in sorted(OUT.glob('*.json')) + [build.IDS_TSV]:
        h.update(p.name.encode())
        h.update(p.read_bytes())
    return h.hexdigest()


@pytest.mark.slow
def test_rebuild_is_idempotent_and_ids_stable(pack):
    """A second build (no audio) changes nothing: same files, same version, same ids."""
    before = digest_pack()
    assert build.main(['--no-audio']) == 0
    assert digest_pack() == before


# ───────────────────────────── level-test pseudowords (types.ts PlacementBank) ─────────────────────────────

def test_placement_bank_shape(pack):
    p = pack['placement']
    check_keys(p, {'pseudo': dict}, {'s2t': dict}, 'placement')
    assert sorted(p['pseudo']) == [str(i) for i in range(7)]
    surfaces = {f for w in pack['words'] for f in [w['hanzi'], *w['forms']]}
    simp = build.simplified_only_chars({c for f in surfaces for c in f})
    for lv, items in p['pseudo'].items():
        assert isinstance(items, list) and len(items) >= 60, (lv, len(items))
        assert len(set(items)) == len(items), lv
        for x in items:
            assert isinstance(x, str) and 2 <= len(x) <= 3 and all(han(c) for c in x), x
            assert not any(c in simp for c in x), x
            assert len(set(x)) == len(x), x
        if int(lv) >= 4:
            assert any(len(x) == 3 for x in items), lv
        else:
            assert all(len(x) == 2 for x in items), lv


def test_s2t_map(pack):
    """Every Simplified form of a pack character maps back to it (typed level-test answers)."""
    import opencc
    t2s = opencc.OpenCC('t2s')
    s2t = pack['placement']['s2t']
    assert len(s2t) > 500
    for k, v in s2t.items():
        assert len(k) == 1 and han(k) and v and all(han(c) for c in v) and k not in v, (k, v)
        assert all(t2s.convert(c) == k for c in v), (k, v)
    for c in {c for s in pack['sentences'] for c in s['hanzi'] if han(c)}:
        simp = t2s.convert(c)
        if simp != c and len(simp) == 1:
            assert c in s2t[simp], c
    assert '發' in s2t['发'] and '這' in s2t['这'] and '學' in s2t['学']


def test_make_s2t_rule():
    class Fake:
        table = {'發': '发', '髮': '发', '學': '学', '中': '中'}

        def convert(self, c):
            return self.table.get(c, c)
    assert build.make_s2t(['發發髮學', '中'], Fake()) == {'发': '發髮', '学': '學'}


def test_pseudowords_are_not_words(pack):
    surfaces = {f for w in pack['words'] for f in [w['hanzi'], *w['forms']]}
    texts = '\n'.join(s['hanzi'] for s in pack['sentences'])
    for lv, items in pack['placement']['pseudo'].items():
        level_chars = {c for w in pack['words'] if w['level'] == int(lv) for f in [w['hanzi'], *w['forms']] for c in f}
        for x in items:
            pieces = {x[i:j] for i in range(len(x)) for j in range(i + 2, len(x) + 1)}
            assert not pieces & surfaces, x
            assert x not in texts, x
            assert set(x) <= level_chars, (lv, x)
            assert not set(x) & build.PSEUDO_SKIP_CHARS, x


def test_pseudowords_not_in_dictionaries(pack):
    cedict, _ = build.load_cedict()
    moe, _, _ = build.load_moe()
    for items in pack['placement']['pseudo'].values():
        for x in items:
            pieces = {x[i:j] for i in range(len(x)) for j in range(i + 2, len(x) + 1)}
            assert not any(p in cedict or p in moe for p in pieces), x


def test_make_pseudowords_rule():
    """Small synthetic case: recombination, rejection of banned/sentence strings, determinism."""
    E = build.Entry
    words = ['學校', '電視', '中心', '朋友', '老師', '公園', '書店', '飯館']
    entries = [E(hanzi=w, syls=[('a', 1)] * 2, forms={}, level=0, pos=['N'], topic=None, proper=False, order=i, rows=[])
               for i, w in enumerate(words)]
    banned = set(words) | {'學視', '電心'}
    sentences = ['我在中館吃飯。']
    a = build.make_pseudowords(entries, banned, sentences, set(), per_level=20)
    b = build.make_pseudowords(entries, banned, sentences, set(), per_level=20)
    assert a == b
    got = a[0]
    assert len(got) == 20
    firsts, lasts = {w[0] for w in words}, {w[-1] for w in words}
    for x in got:
        assert x[0] in firsts and x[-1] in lasts
        assert x not in banned and x != '中館'


# ───────────────────────────── audio and size ─────────────────────────────

def test_audio_files(words, sentences):
    for w in words:
        p = OUT / 'audio' / 'w' / f"{w['id']}.m4a"
        assert w['audio'] == p.exists(), w['id']
        if w['audio']:
            assert w['level'] <= build.AUDIO_MAX_LEVEL
    for s in sentences:
        p = OUT / 'audio' / 's' / f"{s['id']}.m4a"
        assert s['audio'] == p.exists(), s['id']
    for p in (OUT / 'audio').rglob('*'):
        if p.is_file():
            assert p.suffix == '.m4a' and p.stat().st_size > 1000, p


def test_pack_size_limits():
    n, size = build.dir_size(OUT)
    assert n <= 12000, n
    assert size <= 100e6, size
