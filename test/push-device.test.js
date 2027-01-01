// Registering a device for notifications: server and browser sides, with a fake push service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { openDb } from '../server/db.js';
import { initPush } from '../server/push/index.js';
import { registerDevice, registerAndTest } from '../public/js/push.js';

// A browser's pushManager that hands out subscriptions push.example/1, /2…
function browser({ old = null } = {}) {
  let n = 0;
  const make = (endpoint, key) => {
    const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
    const keys = { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') };
    return { endpoint, options: { applicationServerKey: new Uint8Array(key).buffer }, toJSON: () => ({ endpoint, keys }), unsubscribe: async () => { manager.current = null; } };
  };
  const manager = {
    current: null,
    getSubscription: async () => manager.current,
    subscribe: async ({ applicationServerKey }) => (manager.current ??= make(`https://push.example/${++n}`, applicationServerKey)),
  };
  if (old) manager.current = make('https://push.example/old', old);
  return manager;
}

// answers: endpoint path → HTTP status, or null for "no connection". Default 201.
function setup(t, answers = {}, opts) {
  const db = openDb(':memory:');
  const push = initPush(db);
  const sent = [], logs = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname.slice(1);
    sent.push(path);
    const status = path in answers ? answers[path] : 201;
    if (status === null) throw new TypeError('fetch failed');
    return new Response(null, { status });
  });
  t.mock.method(console, 'warn', (...a) => logs.push(a.join(' ')));
  const post = async (path, b) => {
    if (path === 'push/subscribe') { push.subscribe(b.subscription, b.device); return { devices: push.count() }; }
    if (path === 'push/unsubscribe') { push.unsubscribe(b.endpoint); return {}; }
    return push.test({ title: 'Oi' }, b.endpoint);
  };
  const manager = browser(opts);
  const saved = () => db.prepare('SELECT endpoint FROM push_subs').all().map((r) => r.endpoint);
  return { push, manager, sent, logs, saved, ctx: { manager, post, publicKey: push.publicKey, device: 'teste' } };
}

test('a device the server forgot is registered again with the same subscription', async (t) => {
  const s = setup(t);
  await registerDevice(s.ctx);
  s.push.unsubscribe('https://push.example/1');
  assert.deepEqual(s.saved(), []);
  assert.equal((await registerDevice(s.ctx)).devices, 1);
  assert.deepEqual(s.saved(), ['https://push.example/1']);
});

test('an expired subscription is replaced, and the log says why without the endpoint', async (t) => {
  const s = setup(t, { 1: 410 });
  await registerAndTest(s.ctx);
  assert.deepEqual(s.sent, ['1', '2']);
  assert.deepEqual(s.saved(), ['https://push.example/2']);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /410.*push\.example/);
  assert.doesNotMatch(s.logs[0], /push\.example\/1/);
});

test('a subscription made with another key is replaced', async (t) => {
  const s = setup(t, {}, { old: new Uint8Array(65).fill(9) });
  await registerAndTest(s.ctx);
  assert.deepEqual(s.saved(), ['https://push.example/1']);
});

test('refused twice: reports the error and the device ends up off on both sides', async (t) => {
  const s = setup(t, { 1: 403, 2: 403 });
  await assert.rejects(registerAndTest(s.ctx), /erro 403/);
  assert.deepEqual(s.saved(), []);
  assert.equal(s.manager.current, null);
});

test('no internet on the server: says so and keeps the device registered', async (t) => {
  const s = setup(t, { 1: null });
  await assert.rejects(registerAndTest(s.ctx), /internet/);
  assert.deepEqual(s.sent, ['1']);
  assert.deepEqual(s.saved(), ['https://push.example/1']);
});

test('the test only counts the device that asked for it', async (t) => {
  const s = setup(t, { 1: 500 });
  await registerDevice(s.ctx);
  await registerDevice({ ...s.ctx, manager: { getSubscription: async () => ({ ...s.manager.current, endpoint: 'https://push.example/outro', toJSON: () => ({ ...s.manager.current.toJSON(), endpoint: 'https://push.example/outro' }) }) } });
  assert.deepEqual(await s.push.test({ title: 'Oi' }, 'https://push.example/1'), { sent: 0, status: 500 });
  assert.equal(await s.push.notify({ title: 'Oi' }), 1);
});
