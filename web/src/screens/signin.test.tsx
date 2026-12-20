// @vitest-environment jsdom
// §12 Sign-in screen: Log in / Create account, inline validation, server errors, the legacy access code note
// (legacyCode sent on signup) and the "session ended" prefill.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { ALEX, MEI, stubApi, type ApiReply } from '../ui/testing';
import { SignInScreen } from './signin';

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = async () => { await act(async () => { fireEvent.submit(screen.getByLabelText('Username').closest('form')!); }); await flush(); };
const submitText = () => document.querySelector('form button[type=submit]')!.textContent;
const mode = (name: 'Log in' | 'Create account') =>
  act(async () => { fireEvent.click(screen.getAllByRole('button', { name }).find((b) => b.hasAttribute('aria-pressed'))!); });

async function show(settings: Parameters<Engine['setSettings']>[0] = {}) {
  const engine = createMockEngine({ latency: 0, persist: false });
  await engine.setSettings(settings);
  render(<EngineProvider engine={engine}><SignInScreen /></EngineProvider>);
  await flush();
  return engine;
}
const err = (status: number, code: string, message: string): ApiReply => [status, { error: { code, message } }];

describe('Sign-in screen (§12)', () => {
  it('Log in by default; Create account switches the button, the password autocomplete and shows the rules', async () => {
    await show();
    expect(screen.getAllByRole('button', { name: 'Log in' }).find((b) => b.hasAttribute('aria-pressed'))!.getAttribute('aria-pressed')).toBe('true');
    expect(submitText()).toBe('Log in');
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('current-password');
    expect(screen.queryByText(/3–24 characters/)).toBeNull();
    await mode('Create account');
    expect(submitText()).toBe('Create account');
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('new-password');
    expect(screen.getByLabelText('Username').getAttribute('autocomplete')).toBe('username');
    expect(screen.getByText('3–24 characters: a–z, 0–9, _ . -')).toBeTruthy();
    expect(screen.getByText('At least 8 characters')).toBeTruthy();
  });

  it('password show / hide', async () => {
    await show();
    const pw = screen.getByLabelText('Password');
    expect(pw.getAttribute('type')).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(pw.getAttribute('type')).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(pw.getAttribute('type')).toBe('password');
  });

  it('inline validation (create): bad usernames and short passwords never reach the server; usernames are lowercased', async () => {
    const api = stubApi(() => [200, { token: 't', account: MEI }]);
    await show();
    await mode('Create account');
    for (const [u, msg] of [['ab', 'At least 3 characters.'], ['a'.repeat(25), 'At most 24 characters.'], ['mei lin', 'Only letters a–z, numbers and _ . -'], ['méi', 'Only letters a–z, numbers and _ . -']]) {
      type('Username', u); type('Password', 'password1');
      await submit();
      expect(screen.getByText(msg)).toBeTruthy();
    }
    type('Username', 'Mei.Lin'); type('Password', 'short');
    await submit();
    expect(screen.getByText('At least 8 characters.')).toBeTruthy();
    expect(api.fn).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('mei.lin');
    type('Password', 'long enough');
    await submit();
    expect(api.of('/api/auth')[0].body).toEqual({ action: 'signup', username: 'mei.lin', password: 'long enough' });
    expect(api.of('/api/auth')[0].auth).toBeNull();
  });

  it('clear server errors: wrong password, taken, too many tries, sign-ups closed', async () => {
    let reply: ApiReply = err(401, 'unauthorized', 'Wrong username or password');
    stubApi(() => reply);
    await show();
    type('Username', 'alex'); type('Password', 'password1');
    await submit();
    expect(screen.getByText('Wrong username or password.')).toBeTruthy();
    expect(screen.getByLabelText('Password').getAttribute('aria-invalid')).toBe('true');

    reply = err(429, 'limit', 'Too many login attempts; wait 15 minutes.'); // the server's words
    await submit();
    expect(screen.getByText('Too many login attempts; wait 15 minutes.')).toBeTruthy();

    await mode('Create account');
    reply = err(409, 'conflict', 'Taken');
    await submit();
    expect(screen.getByText('That username is taken.')).toBeTruthy();
    expect(screen.getByLabelText('Username').getAttribute('aria-invalid')).toBe('true');

    reply = err(429, 'limit', 'Sign-ups are closed for now');
    await submit();
    expect(screen.getByText('Sign-ups are closed for now')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Continue offline/ })).toBeNull();
  });

  it('success: engine.signIn gets the token and account; the device is onboarded', async () => {
    stubApi(() => [200, { token: 'tok-new', account: MEI }]);
    const engine = await show();
    const signIn = vi.spyOn(engine, 'signIn');
    await mode('Create account');
    type('Username', 'mei'); type('Password', 'password1');
    await submit(); await flush();
    expect(signIn).toHaveBeenCalledWith({ token: 'tok-new', account: MEI });
    expect(engine.settings()).toMatchObject({ token: 'tok-new', account: MEI, onboarded: true });
  });

  it('legacy access code: Create account first, a note, and legacyCode goes along with the signup (then it is cleared)', async () => {
    const api = stubApi(() => [200, { token: 'tok-alex', account: ALEX, migrated: 1234 }]);
    const engine = await show({ accessCode: 'old-secret' });
    expect(submitText()).toBe('Create account');
    expect(screen.getByText('Create your account — your progress on this device comes with you.')).toBeTruthy();
    type('Username', 'alex'); type('Password', 'password1');
    await submit(); await flush();
    expect(api.of('/api/auth')[0].body).toEqual({ action: 'signup', username: 'alex', password: 'password1', legacyCode: 'old-secret' });
    expect(engine.settings()).toMatchObject({ token: 'tok-alex', account: ALEX, accessCode: null, onboarded: true });
  });

  it('legacy code is never sent with a login', async () => {
    const api = stubApi(() => [200, { token: 'tok-alex', account: ALEX }]);
    await show({ accessCode: 'old-secret' });
    await mode('Log in');
    expect(screen.queryByText(/comes with you/)).toBeNull();
    type('Username', 'alex'); type('Password', 'password1');
    await submit();
    expect(api.of('/api/auth')[0].body).toEqual({ action: 'login', username: 'alex', password: 'password1' });
  });

  it('session ended: Log in with the username filled in and "Your session ended. Log in again."', async () => {
    const api = stubApi(() => [200, { token: 'tok-again', account: ALEX }]);
    const engine = await show({ onboarded: true, token: null, account: ALEX, accessCode: 'old-secret' });
    expect(submitText()).toBe('Log in');
    expect(screen.getByText('Your session ended. Log in again.')).toBeTruthy();
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('alex');
    type('Password', 'password1');
    await submit(); await flush();
    expect(api.of('/api/auth')[0].body).toEqual({ action: 'login', username: 'alex', password: 'password1' });
    expect(engine.settings().token).toBe('tok-again');
  });

  it('server unreachable: Continue offline (no token, offline flag)', async () => {
    stubApi(() => [503, { error: { code: 'not-configured', message: 'no store' } }]);
    const engine = await show();
    type('Username', 'alex'); type('Password', 'password1');
    await submit();
    expect(screen.getByText(/Can’t reach the server\. You can continue offline/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Continue offline/ })); });
    expect(engine.settings()).toMatchObject({ token: null, onboarded: true });
    expect(localStorage.getItem('diandian.offline')).toBe('1');
  });
});

describe('§13 sign-up approval', () => {
  const PAT = { id: 'u9', username: 'pat', admin: false, ai: false, status: 'pending' as const };

  it('a pending sign-up says the account was created and waits for approval, then lets them in', async () => {
    const api = stubApi(() => [200, { token: 'tok-pat', account: PAT }]);
    const engine = await show();
    const signIn = vi.spyOn(engine, 'signIn');
    await mode('Create account');
    type('Username', 'pat'); type('Password', 'password1');
    await submit(); await flush();
    expect(screen.getByRole('heading', { name: 'Account created' })).toBeTruthy();
    expect(screen.getByText(/is waiting for approval/).textContent)
      .toBe('pat is waiting for approval. You can start now: your practice is saved on this device and uploads once you’re approved.');
    expect(signIn).not.toHaveBeenCalled();
    expect(engine.settings().onboarded).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start practising' })); });
    await flush();
    expect(signIn).toHaveBeenCalledWith({ token: 'tok-pat', account: PAT });
    expect(engine.settings()).toMatchObject({ token: 'tok-pat', account: PAT, onboarded: true });
    expect(api.of('/api/auth')).toHaveLength(1);
  });

  it('a pending account logging in goes straight in (Home shows the note)', async () => {
    stubApi(() => [200, { token: 'tok-pat', account: PAT }]);
    const engine = await show();
    type('Username', 'pat'); type('Password', 'password1');
    await submit(); await flush();
    expect(screen.queryByText('Account created')).toBeNull();
    expect(engine.settings()).toMatchObject({ token: 'tok-pat', onboarded: true });
  });

  it('sign-ups closed: the server’s words', async () => {
    stubApi(() => err(403, 'forbidden', 'Sign-ups are closed right now'));
    await show();
    await mode('Create account');
    type('Username', 'pat'); type('Password', 'password1');
    await submit();
    expect(screen.getByText('Sign-ups are closed right now')).toBeTruthy();
  });
});
