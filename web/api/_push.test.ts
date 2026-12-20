// §13 web push helpers. The web-push package is mocked: nothing is ever sent, and the keys are fakes.
import { afterEach, describe, expect, it, vi } from 'vitest';

const sendNotification = vi.fn();
vi.mock('web-push', () => {
  class WebPushError extends Error {
    constructor(message: string, readonly statusCode: number) {
      super(message);
    }
  }
  const mod = { sendNotification: (...a: unknown[]) => sendNotification(...a), WebPushError };
  return { default: mod, ...mod };
});

import { cleanSubscription, DEFAULT_SUBJECT, notifySignup, pushConfig, sendToAdmin, webPushSend } from './_push';
import { MemoryStore } from './_store';
import { FAKE_VAPID_ENV, fakeSubscription, makeUser } from './_testutil';

afterEach(() => {
  sendNotification.mockReset();
});

describe('pushConfig', () => {
  it('null unless both keys are set and well-formed', () => {
    expect(pushConfig({})).toBeNull();
    expect(pushConfig({ VAPID_PUBLIC_KEY: FAKE_VAPID_ENV.VAPID_PUBLIC_KEY })).toBeNull();
    expect(pushConfig({ ...FAKE_VAPID_ENV, VAPID_PUBLIC_KEY: 'abc' })).toBeNull();
    expect(pushConfig({ ...FAKE_VAPID_ENV, VAPID_PRIVATE_KEY: 'not base64!' })).toBeNull();
  });
  it('the subject defaults to the app URL; a mailto: or https: subject is kept', () => {
    expect(pushConfig(FAKE_VAPID_ENV)).toEqual({ publicKey: FAKE_VAPID_ENV.VAPID_PUBLIC_KEY, privateKey: FAKE_VAPID_ENV.VAPID_PRIVATE_KEY, subject: DEFAULT_SUBJECT });
    expect(pushConfig({ ...FAKE_VAPID_ENV, VAPID_SUBJECT: 'mailto:me@example.com' })!.subject).toBe('mailto:me@example.com');
    expect(pushConfig({ ...FAKE_VAPID_ENV, VAPID_SUBJECT: 'whatever' })!.subject).toBe(DEFAULT_SUBJECT);
  });
});

describe('cleanSubscription', () => {
  it('keeps only endpoint and keys of a well-formed subscription', () => {
    const sub = fakeSubscription(4);
    expect(cleanSubscription({ ...sub, extra: 'x' })).toEqual({ endpoint: sub.endpoint, keys: sub.keys });
    expect(cleanSubscription(fakeSubscription(1, 'fcm.googleapis.com'))).not.toBeNull();
    for (const endpoint of ['https://[::1]/x', 'https://10.0.0.1/x', 'https://push.localhost/x', 'https://user:pw@web.push.apple.com/x', 'https://web.push.apple.com:8443/x', 'not a url']) {
      expect(cleanSubscription({ ...sub, endpoint })).toBeNull();
    }
    // p256dh must be an uncompressed P-256 point (65 bytes starting with 4)
    expect(cleanSubscription({ ...sub, keys: { ...sub.keys, p256dh: Buffer.alloc(65, 5).toString('base64url') } })).toBeNull();
  });
});

describe('webPushSend (the web-push package)', () => {
  const config = pushConfig(FAKE_VAPID_ENV)!;
  it('sends with the VAPID details, TTL and aes128gcm, and answers the status code', async () => {
    sendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const sub = fakeSubscription(1);
    expect(await webPushSend(sub, '{"title":"t"}', { ttl: 86_400, timeoutMs: 2000, config })).toBe(201);
    expect(sendNotification).toHaveBeenCalledWith({ endpoint: sub.endpoint, keys: sub.keys }, '{"title":"t"}', {
      TTL: 86_400,
      timeout: 2000,
      urgency: 'normal',
      contentEncoding: 'aes128gcm',
      vapidDetails: { subject: DEFAULT_SUBJECT, publicKey: config.publicKey, privateKey: config.privateKey },
    });
  });
  it('a push-service error answers its status; a network error rejects', async () => {
    const { WebPushError } = (await import('web-push')) as unknown as { WebPushError: new (m: string, s: number) => Error };
    sendNotification.mockRejectedValueOnce(new WebPushError('gone', 410));
    expect(await webPushSend(fakeSubscription(1), 'x', { ttl: 1, timeoutMs: 1, config })).toBe(410);
    sendNotification.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(webPushSend(fakeSubscription(1), 'x', { ttl: 1, timeoutMs: 1, config })).rejects.toThrow('ECONNRESET');
  });
  it('sendToAdmin uses it by default', async () => {
    sendNotification.mockResolvedValue({ statusCode: 201 });
    const store = new MemoryStore();
    const boss = await makeUser(store, { admin: true });
    await store.set(`push:${boss.id}`, JSON.stringify([{ ...fakeSubscription(1), added: 1 }]));
    expect(await sendToAdmin(store, { title: 't', body: 'b', url: '#/admin' }, { env: FAKE_VAPID_ENV })).toEqual({ sent: 1, devices: 1 });
    expect(JSON.parse(sendNotification.mock.calls[0][1] as string)).toEqual({ title: 't', body: 'b', url: '#/admin' });
  });
});

describe('notifySignup', () => {
  it('waits at most waitMs for a slow push service and never throws', async () => {
    const store = new MemoryStore();
    const boss = await makeUser(store, { admin: true });
    await store.set(`push:${boss.id}`, JSON.stringify([{ ...fakeSubscription(1), added: 1 }]));
    const hang = () => new Promise<number>(() => undefined);
    const t0 = Date.now();
    await notifySignup(store, 'mei', true, { env: FAKE_VAPID_ENV, send: hang, waitMs: 50 });
    expect(Date.now() - t0).toBeLessThan(1000);
    await expect(notifySignup(store, 'mei', true, { env: FAKE_VAPID_ENV, send: () => Promise.reject(new Error('x')) })).resolves.toBeUndefined();
    // a broken store doesn't throw either
    vi.spyOn(store, 'get').mockRejectedValue(new Error('redis down'));
    await expect(notifySignup(store, 'mei', true, { env: FAKE_VAPID_ENV, send: hang, waitMs: 50 })).resolves.toBeUndefined();
  });
});
