// 15-word sample pack in the real format (CONTRACTS.md §1). For tests and the mock engine.
import type { CharInfo, Manifest, Sentence, Word } from '../engine/types';
import manifestJson from './pack/manifest.json';
import wordsJson from './pack/words.fixture.json';
import sentencesJson from './pack/sentences.fixture.json';
import charsJson from './pack/chars.fixture.json';

export const fixtureManifest = manifestJson as unknown as Manifest;
export const fixtureWords = wordsJson as unknown as Word[];
export const fixtureSentences = sentencesJson as unknown as Sentence[];
export const fixtureChars = charsJson as unknown as CharInfo[];

/** Serves the pack like `/content/*` does, for code that fetches. */
export function fixtureFetch(): typeof fetch {
  const files: Record<string, unknown> = {
    'manifest.json': fixtureManifest,
    [fixtureManifest.files.words]: fixtureWords,
    [fixtureManifest.files.sentences]: fixtureSentences,
    [fixtureManifest.files.chars]: fixtureChars,
  };
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const name = url.split('/content/').pop()!.split('?')[0];
    if (name in files) return new Response(JSON.stringify(files[name]), { headers: { 'content-type': 'application/json' } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}
