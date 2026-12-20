// @vitest-environment jsdom
// §14 Own keys (BYOK) in the app: Settings → My keys, keys kept only on this device (bound to the account, removed on
// sign-out), sent as headers ONLY with Talk / Speaking requests, and Talk showing which key is in use.
// Every request goes to a stubbed fetch; the keys are made up.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWN_KEY_HEADERS } from '../../api/_keyshape';
import type { Account, Engine } from '../engine/types';
import { postJson, scoreSpeech, talk, testAnthropicKey, testSpeechKey, transcribe, getStatus as realGetStatus } from '../ui/api';
import { completeSignIn, signOut } from '../ui/auth';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import {
  clearMyKeys, MY_KEYS_STORAGE, myKeys, saveAnthropicKey, saveSpeechKey, removeAnthropicKey,
} from '../ui/my-keys';
import { WordBubbleProvider } from '../ui/ruby';
import { AI_OFF, clearStatusCache } from '../ui/status';
import { ALEX, MEI, okStatus, stubApi, type ApiCall } from '../ui/testing';
import { getStatus } from '../ui/voice';
import { SettingsScreen } from './settings';
import { TalkScreen } from './talk';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), getStatus: vi.fn(), play: vi.fn(async () => undefined), stopAudio: vi.fn(), speakText: vi.fn() }));

const ANT_KEY = 'sk-ant-api03-FAKEfakeFAKEfakeFAKEfakeFAKEfake0123456789_-abcdWXYZ';
const SPEECH_KEY = '0123456789abcdef0123456789abcdef';
const OWN_HEADERS = Object.values(OWN_KEY_HEADERS);
const ownHeadersOf = (c: ApiCall) => OWN_HEADERS.filter((h) => c.headers.has(h));

beforeEach(() => {
  localStorage.clear();
  clearStatusCache();
  window.history.replaceState(null, '', '/#/settings');
  window.scrollTo = () => undefined;
  Element.prototype.scrollTo = function () { /* jsdom has no layout */ };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el); });

async function signedIn(account: Account, ui: ReactNode, engine: Engine = createMockEngine({ latency: 0, persist: false })) {
  vi.mocked(getStatus).mockImplementation(async () => okStatus(account, { sync: true, speech: false, talk: false, ownKeys: true } as never));
  await engine.setSettings({ onboarded: true, token: `tok-${account.username}`, account });
  render(<EngineProvider engine={engine}><WordBubbleProvider>{ui}</WordBubbleProvider></EngineProvider>);
  await flush(); await flush();
  return engine;
}
const keysBox = () => within(screen.getByText('My keys').closest('.grp') as HTMLElement);
/** Every localStorage value except the own-keys entry. */
const otherStorage = () => Object.keys(localStorage).filter((k) => k !== MY_KEYS_STORAGE).map((k) => localStorage.getItem(k) ?? '').join('\n');

describe('the on-device key store', () => {
  it('keys belong to the account that saved them; another account on this device sees none', () => {
    saveAnthropicKey(MEI.id, ANT_KEY);
    saveSpeechKey(MEI.id, SPEECH_KEY, ' East Asia ');
    expect(myKeys(MEI.id)).toMatchObject({ anthropic: { key: ANT_KEY }, speech: { key: SPEECH_KEY, region: 'eastasia' } });
    expect(myKeys(ALEX.id)).toEqual({ speech: null, anthropic: null });
    expect(myKeys(null)).toEqual({ speech: null, anthropic: null });
    // saving for another account drops the first one's keys
    saveAnthropicKey(ALEX.id, ANT_KEY);
    expect(myKeys(MEI.id)).toEqual({ speech: null, anthropic: null });
  });

  it('ignores a damaged or tampered entry', () => {
    localStorage.setItem(MY_KEYS_STORAGE, JSON.stringify({ owner: MEI.id, anthropic: { key: 'not a key' }, speech: { key: SPEECH_KEY, region: 'evil.com' } }));
    expect(myKeys(MEI.id)).toEqual({ speech: null, anthropic: null });
    localStorage.setItem(MY_KEYS_STORAGE, '{oops');
    expect(myKeys(MEI.id)).toEqual({ speech: null, anthropic: null });
  });

  it('removing the last key removes the entry', () => {
    saveAnthropicKey(MEI.id, ANT_KEY);
    removeAnthropicKey(MEI.id);
    expect(localStorage.getItem(MY_KEYS_STORAGE)).toBeNull();
  });

  it('sign-out removes them from this device', async () => {
    stubApi(() => [200, { account: null }]);
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, token: 'tok-mei', account: MEI });
    saveAnthropicKey(MEI.id, ANT_KEY);
    saveSpeechKey(MEI.id, SPEECH_KEY, 'eastasia');
    await signOut(engine);
    expect(localStorage.getItem(MY_KEYS_STORAGE)).toBeNull();
    expect(myKeys(MEI.id)).toEqual({ speech: null, anthropic: null });
  });

  it('another account signing in on this device removes the previous owner’s keys; the same account keeps them', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    saveAnthropicKey(MEI.id, ANT_KEY);
    await completeSignIn(engine, { token: 'tok-mei', account: MEI }, { maxMs: 50 });
    expect(myKeys(MEI.id).anthropic?.key).toBe(ANT_KEY);
    await completeSignIn(engine, { token: 'tok-alex', account: ALEX }, { maxMs: 50 });
    expect(localStorage.getItem(MY_KEYS_STORAGE)).toBeNull();
  });
});

describe('keys go only with Talk and Speaking requests', () => {
  it('status and account calls never carry a key; Talk carries only the Anthropic key; Speaking only the Azure key', async () => {
    const api = stubApi(() => [200, { ok: true }]);
    const speech = { key: SPEECH_KEY, region: 'eastasia' };
    const anthropic = { key: ANT_KEY };
    const wav = new Blob([new Uint8Array(100)], { type: 'audio/wav' });
    await realGetStatus('tok');
    await postJson('/api/auth', { action: 'me' }, 'tok');
    await postJson('/api/sync', { events: [] }, 'tok');
    await talk({ chatId: 'c', scenario: 's', level: 0, targets: [], messages: [{ role: 'user', text: '你好' }] }, 'tok', anthropic);
    await scoreSpeech(wav, '你好', 'tok', speech);
    await transcribe(wav, 'tok', speech);
    await testSpeechKey(speech, 'tok');
    await testAnthropicKey(anthropic, 'tok');
    await talk({ chatId: 'c', scenario: 's', level: 0, targets: [], messages: [{ role: 'user', text: '你好' }] }, 'tok', null);
    await scoreSpeech(wav, '你好', 'tok');

    const [status, auth, sync, talkOwn, score, stt, tSpeech, tAnt, talkApp, scoreApp] = api.calls;
    for (const c of [status, auth, sync, talkApp, scoreApp]) expect(ownHeadersOf(c)).toEqual([]);
    expect(ownHeadersOf(talkOwn)).toEqual([OWN_KEY_HEADERS.anthropicKey]);
    expect(talkOwn.headers.get(OWN_KEY_HEADERS.anthropicKey)).toBe(ANT_KEY);
    for (const c of [score, stt, tSpeech]) {
      expect(ownHeadersOf(c).sort()).toEqual([OWN_KEY_HEADERS.speechKey, OWN_KEY_HEADERS.speechRegion].sort());
      expect(c.headers.get(OWN_KEY_HEADERS.speechRegion)).toBe('eastasia');
    }
    expect(tSpeech.url).toBe('/api/speech?mode=test');
    expect(tAnt.url).toBe('/api/talk?mode=test');
    expect(ownHeadersOf(tAnt)).toEqual([OWN_KEY_HEADERS.anthropicKey]);
    // never in a URL
    for (const c of api.calls) expect(c.url).not.toContain(ANT_KEY);
    for (const c of api.calls) expect(c.url).not.toContain(SPEECH_KEY);
  });
});

describe('Settings → My keys', () => {
  it('empty: both forms with where-to-get-a-key links, nothing set', async () => {
    await signedIn(MEI, <SettingsScreen />);
    const box = keysBox();
    expect(box.getByText(/your own cost/)).toBeTruthy();
    expect(box.getAllByText('Not set')).toHaveLength(2);
    expect((box.getByLabelText('Speech key') as HTMLInputElement).type).toBe('password');
    expect((box.getByLabelText('Anthropic API key') as HTMLInputElement).type).toBe('password');
    expect(box.getByRole('link', { name: 'create a Speech resource' }).getAttribute('href')).toContain('portal.azure.com');
    expect(box.getByRole('link', { name: 'Claude Console' }).getAttribute('href')).toBe('https://console.anthropic.com/settings/keys');
  });

  it('a malformed key is not saved', async () => {
    await signedIn(MEI, <SettingsScreen />);
    const box = keysBox();
    fireEvent.change(box.getByLabelText('Anthropic API key'), { target: { value: 'hello' } });
    const form = box.getByLabelText('Anthropic API key').closest('form')!;
    await act(async () => { fireEvent.submit(form); });
    expect(box.getByText(/doesn’t look like an Anthropic API key/)).toBeTruthy();
    expect(localStorage.getItem(MY_KEYS_STORAGE)).toBeNull();
  });

  it('save → masked, "Saved on this device only", not in the synced settings or anywhere else; no request made', async () => {
    const api = stubApi(() => [200, {}]);
    const engine = await signedIn(MEI, <SettingsScreen />);
    const before = api.calls.length;
    const box = keysBox();
    fireEvent.change(box.getByLabelText('Anthropic API key'), { target: { value: `  ${ANT_KEY} ` } });
    await act(async () => { fireEvent.submit(box.getByLabelText('Anthropic API key').closest('form')!); });
    fireEvent.change(box.getByLabelText('Speech key'), { target: { value: SPEECH_KEY } });
    fireEvent.change(box.getByLabelText('Region'), { target: { value: 'japaneast' } });
    await act(async () => { fireEvent.submit(box.getByLabelText('Speech key').closest('form')!); });
    expect(box.getByText('sk-ant-…WXYZ')).toBeTruthy();
    expect(box.getByText('••••cdef')).toBeTruthy();
    expect(box.getByText('· japaneast')).toBeTruthy();
    expect(box.getAllByText(/Saved on this device only/)).toHaveLength(2);
    expect(box.getAllByText('Your key')).toHaveLength(2);
    expect(document.body.innerHTML).not.toContain(ANT_KEY);
    expect(document.body.innerHTML).not.toContain(SPEECH_KEY);
    expect(JSON.stringify(engine.settings())).not.toContain(ANT_KEY);
    expect(otherStorage()).not.toContain(ANT_KEY);
    expect(otherStorage()).not.toContain(SPEECH_KEY);
    expect(myKeys(MEI.id).anthropic?.key).toBe(ANT_KEY); // trimmed
    expect(api.calls.length).toBe(before);
  });

  it('Test OK → "Works"; Test failed → the reason; Remove → the form again', async () => {
    let answer: [number, unknown] = [200, { ok: true, service: 'anthropic', detail: 'claude-haiku-5-5' }];
    const api = stubApi(() => answer);
    saveAnthropicKey(MEI.id, ANT_KEY);
    await signedIn(MEI, <SettingsScreen />);
    const box = keysBox();
    const card = within(box.getByText('Anthropic (Claude)').closest('.mk') as HTMLElement);
    await click(card.getByRole('button', { name: 'Test' }));
    await flush();
    expect(card.getByText(/Works · saved on this device only/)).toBeTruthy();
    const call = api.calls.find((c) => c.url === '/api/talk?mode=test')!;
    expect(call.headers.get(OWN_KEY_HEADERS.anthropicKey)).toBe(ANT_KEY);
    expect(call.auth).toBe('Bearer tok-mei');

    answer = [400, { error: { code: 'key-rejected', message: 'Anthropic didn’t accept this key (wrong, disabled or deleted).' } }];
    await click(card.getByRole('button', { name: 'Test' }));
    await flush();
    expect(card.getByRole('alert').textContent).toContain('Anthropic didn’t accept this key');

    await click(card.getByRole('button', { name: 'Remove' }));
    expect(card.getByLabelText('Anthropic API key')).toBeTruthy();
    expect(myKeys(MEI.id).anthropic).toBeNull();
  });

  it('a pending account sees that its keys work after approval', async () => {
    await signedIn({ ...MEI, status: 'pending' }, <SettingsScreen />);
    expect(keysBox().getByText(/once the admin approves your account/)).toBeTruthy();
  });

  it('signed out: no forms, just a note', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, token: null, account: null });
    render(<EngineProvider engine={engine}><WordBubbleProvider><SettingsScreen /></WordBubbleProvider></EngineProvider>);
    await flush();
    expect(keysBox().getByText(/Log in to use your own keys/)).toBeTruthy();
    expect(keysBox().queryByLabelText('Anthropic API key')).toBeNull();
  });
});

describe('Talk shows which key is in use', () => {
  it('without an own key: "App\'s key", and an account without Talk & Speaking is pointed to My keys', async () => {
    await signedIn(MEI, <TalkScreen />);
    expect(screen.getByText("App's key")).toBeTruthy();
    expect(screen.getByText(AI_OFF)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Settings → My keys' })).toBeTruthy();
  });

  it('with an own key: "Your key", no admin message, and the message goes with the key (status calls without it)', async () => {
    clearMyKeys();
    saveAnthropicKey(MEI.id, ANT_KEY);
    const api = stubApi(({ path }) => path === '/api/talk'
      ? [200, { reply: '好的！', correction: null, left: 39, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 }, budget: null, ownKey: true }]
      : [200, {}]);
    await signedIn(MEI, <TalkScreen scenario="ordering-bubble-tea" />);
    expect(screen.queryByText(AI_OFF)).toBeNull();
    expect(screen.getByText('Your key')).toBeTruthy();
    const input = screen.getByLabelText('Your message') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: '我要一杯奶茶' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    await flush();
    const sent = api.of('/api/talk');
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.get(OWN_KEY_HEADERS.anthropicKey)).toBe(ANT_KEY);
    expect(sent[0].auth).toBe('Bearer tok-mei');
    expect(document.querySelectorAll('.msg.ai')).toHaveLength(2); // the opening line + the reply
    for (const c of api.calls.filter((c) => c.path !== '/api/talk')) expect(ownHeadersOf(c)).toEqual([]);
  });

  it('a rejected own key shows the server’s words, not the admin message', async () => {
    saveAnthropicKey(MEI.id, ANT_KEY);
    stubApi(() => [400, { error: { code: 'key-rejected', message: 'Your Anthropic account needs credit (Claude Console → Billing).' } }]);
    await signedIn(MEI, <TalkScreen scenario="ordering-bubble-tea" />);
    const input = screen.getByLabelText('Your message') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '你好' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('Your Anthropic account needs credit (Claude Console → Billing). Settings → My keys');
  });

  it('a pending account with an own key is told to wait for approval', async () => {
    saveAnthropicKey(MEI.id, ANT_KEY);
    await signedIn({ ...MEI, status: 'pending' }, <TalkScreen />);
    expect(screen.getByText(/Your own key works once the admin approves it/)).toBeTruthy();
  });
});
