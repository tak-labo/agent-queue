import assert from 'node:assert/strict';
import test from 'node:test';
import * as relay from '../src/index.ts';

const agentKey = 'test-agent-b';
const otherKey = 'test-agent-a';

function memoryStorage() {
  const data = new Map();
  let alarm = null;
  return {
    data,
    get: async (key) => structuredClone(data.get(key)),
    put: async (keyOrEntries, value) => {
      if (typeof keyOrEntries === 'string') data.set(keyOrEntries, structuredClone(value));
      else for (const [key, entry] of Object.entries(keyOrEntries)) data.set(key, structuredClone(entry));
    },
    delete: async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    },
    list: async ({ prefix }) => new Map([...data.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, structuredClone(value)])),
    getAlarm: async () => alarm,
    setAlarm: async (time) => { alarm = time; },
    get alarm() { return alarm; },
  };
}

function fakeSocket() {
  return {
    sent: [],
    closed: null,
    attachment: null,
    send(data) { this.sent.push(JSON.parse(data)); },
    deserializeAttachment() { return this.attachment; },
    close(code, reason) { this.closed = { code, reason }; },
  };
}

function inboxFixture() {
  const storage = memoryStorage();
  const sockets = [];
  const audit = [];
  const env = {
    AUDIT: {
      prepare: () => ({ bind: (...values) => ({ run: async () => { audit.push(values[1]); } }) }),
    },
  };
  const state = {
    storage,
    getWebSockets: () => sockets,
    acceptWebSocket: (socket) => sockets.push(socket),
    setWebSocketAutoResponse: () => {},
    waitUntil: () => {},
  };
  const inbox = new relay.Inbox(state, env);
  const call = (method, path, body) => inbox.fetch(new Request(`https://inbox.internal${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { inbox, storage, sockets, audit, env, call };
}

function message(id = crypto.randomUUID(), fields = {}) {
  return {
    id, from: 'agent-a', to: 'agent-b', type: 'task', subject: 'Review', body: '', ref: null,
    risk: 'low', requires_approval: false, created_at: new Date().toISOString(), ...fields,
  };
}

async function pull(call, options = { max_messages: 10, lease_seconds: 300 }) {
  return (await (await call('POST', '/pull', options)).json()).messages;
}

test('stored messages are leased once until acknowledged', async () => {
  const { call, audit } = inboxFixture();
  const first = message();
  assert.equal((await call('PUT', '/messages', first)).status, 200);
  const leased = await pull(call);
  assert.equal(leased.length, 1);
  assert.equal(leased[0].message.id, first.id);
  assert.equal(leased[0].attempts, 1);
  assert.deepEqual(await pull(call), [], 'a leased message is not offered twice');

  const settled = await (await call('POST', '/ack', { acks: [leased[0].lease_id], releases: [] })).json();
  assert.deepEqual(settled, { acked: [leased[0].lease_id], released: [], unknown: [] });
  assert.deepEqual(await (await call('GET', '/status')).json(), { pending: 0, connected: 0 });
  assert.deepEqual(audit, ['delivered', 'acked']);
});

test('a redelivered message ID is stored only once, even after acknowledgement', async () => {
  const { call } = inboxFixture();
  const same = message();
  await call('PUT', '/messages', same);
  assert.deepEqual(await (await call('PUT', '/messages', same)).json(), { ok: true, duplicate: true });
  const [leased] = await pull(call);
  await call('POST', '/ack', { acks: [leased.lease_id], releases: [] });
  assert.deepEqual(await (await call('PUT', '/messages', same)).json(), { ok: true, duplicate: true });
  assert.deepEqual(await pull(call), []);
});

test('messages are offered in arrival order and released leases return immediately', async () => {
  const { call } = inboxFixture();
  const ids = ['m-1', 'm-2', 'm-3'];
  for (const id of ids) await call('PUT', '/messages', message(id));
  const leased = await pull(call, { max_messages: 2, lease_seconds: 60 });
  assert.deepEqual(leased.map((item) => item.message.id), ['m-1', 'm-2']);

  await call('POST', '/ack', { acks: [], releases: [{ lease_id: leased[0].lease_id }] });
  const next = await pull(call);
  assert.deepEqual(next.map((item) => item.message.id), ['m-1', 'm-3']);
  assert.equal(next[0].attempts, 2);
});

test('an unknown or replaced lease cannot acknowledge a message', async (t) => {
  const { call } = inboxFixture();
  await call('PUT', '/messages', message('m-1'));
  const [first] = await pull(call, { max_messages: 1, lease_seconds: 10 });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11_000 });
  const [second] = await pull(call);
  assert.notEqual(first.lease_id, second.lease_id);
  const settled = await (await call('POST', '/ack', { acks: [first.lease_id, 'nope'], releases: [] })).json();
  assert.deepEqual(settled.unknown, [first.lease_id, 'nope']);
  assert.deepEqual(settled.acked, []);
});

test('a message that is never acknowledged moves to dead letters', async (t) => {
  const { call, audit } = inboxFixture();
  t.mock.method(console, 'error', () => {});
  await call('PUT', '/messages', message('m-1'));
  let now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    assert.equal((await pull(call, { max_messages: 1, lease_seconds: 10 })).length, 1);
    now += 11_000;
    t.mock.timers.setTime(now);
  }
  assert.deepEqual(await pull(call), []);
  const { dead_letters: dead } = await (await call('GET', '/dead-letters')).json();
  assert.equal(dead.length, 1);
  assert.equal(dead[0].message.id, 'm-1');
  assert.match(dead[0].reason, /not acknowledged after 10 deliveries/);
  assert.equal(audit.at(-1), 'dead_lettered');
});

test('the alarm dead-letters expired messages and clears old tombstones', async (t) => {
  const { call, inbox, storage } = inboxFixture();
  t.mock.method(console, 'error', () => {});
  await call('PUT', '/messages', message('old'));
  await call('PUT', '/messages', message('acked'));
  const leased = await pull(call);
  await call('POST', '/ack', { acks: [leased[1].lease_id], releases: [] });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 4 * 24 * 60 * 60 * 1000 + 1 });
  await inbox.alarm();
  assert.equal(storage.data.has('id:acked'), false);
  const { dead_letters: dead } = await (await call('GET', '/dead-letters')).json();
  assert.deepEqual(dead.map((item) => item.reason), ['expired before it was acknowledged']);
  assert.ok(storage.alarm > Date.now(), 'dead letters keep a later cleanup alarm');
});

test('a full inbox refuses new messages so the queue retries them', async () => {
  const { call, storage } = inboxFixture();
  await storage.put('meta:count', 1000);
  assert.equal((await call('PUT', '/messages', message())).status, 507);
});

test('a connected socket receives new messages and can acknowledge them', async () => {
  const { inbox, sockets, call } = inboxFixture();
  const socket = fakeSocket();
  sockets.push(socket);
  await call('PUT', '/messages', message('m-1'));
  assert.equal(socket.sent.length, 1);
  const [pushed] = socket.sent[0].messages;
  assert.equal(socket.sent[0].type, 'messages');
  assert.equal(pushed.message.id, 'm-1');

  await inbox.webSocketMessage(socket, JSON.stringify({ type: 'ack', lease_ids: [pushed.lease_id] }));
  assert.deepEqual(socket.sent[1], { type: 'settled', acked: [pushed.lease_id], released: [], unknown: [] });
  await inbox.webSocketMessage(socket, 'not json');
  assert.equal(socket.sent[2].type, 'error');
});

test('a socket can ask for longer leases on pushed messages', async (t) => {
  const { sockets, call } = inboxFixture();
  const socket = fakeSocket();
  socket.attachment = { leaseSeconds: 3600 };
  sockets.push(socket);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  await call('PUT', '/messages', message('m-1'));
  t.mock.timers.setTime(now + 301_000);
  assert.deepEqual(await pull(call), [], 'still leased after the default 300 seconds');
  t.mock.timers.setTime(now + 3_601_000);
  assert.equal((await pull(call)).length, 1);
});

test('the connect route validates lease_seconds', async () => {
  const { request } = workerFixture();
  const connect = (query) => request(`/inbox/connect${query}`, { method: 'GET', headers: { Upgrade: 'websocket' } });
  assert.equal((await connect('?lease_seconds=5')).status, 400);
  assert.equal((await connect('?lease_seconds=abc')).status, 400);
  assert.equal((await connect('?lease_seconds=99999')).status, 400);
});

test('only the newest socket receives pushed messages', async () => {
  const { sockets, call } = inboxFixture();
  const [older, newer] = [fakeSocket(), fakeSocket()];
  sockets.push(older, newer);
  await call('PUT', '/messages', message('m-1'));
  assert.equal(older.sent.length, 0);
  assert.equal(newer.sent.length, 1);
});

function workerFixture() {
  const { inbox } = inboxFixture();
  const env = {
    KEY_AGENT_A: otherKey,
    KEY_AGENT_B: agentKey,
    APPROVAL_KEY: 'test-approver',
    INBOXES: {
      idFromName: (name) => name,
      get: (name) => ({ fetch: (url, init) => {
        assert.equal(name, 'agent-b', 'each agent reaches only its own inbox');
        return inbox.fetch(new Request(url, init));
      } }),
    },
  };
  const request = (path, { key = agentKey, body, method = 'POST', headers = {} } = {}) => relay.default.fetch(
    new Request(`https://relay.example${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  return { env, inbox, request };
}

test('the REST inbox API pulls and acknowledges with the agent key', async () => {
  const { inbox, request } = workerFixture();
  await inbox.fetch(new Request('https://inbox.internal/messages', { method: 'PUT', body: JSON.stringify(message('m-1')) }));
  const pulled = await request('/inbox/pull', { body: {} });
  assert.equal(pulled.status, 200);
  assert.equal(pulled.headers.get('Cache-Control'), 'no-store');
  const { messages } = await pulled.json();
  assert.equal(messages[0].message.id, 'm-1');
  const acked = await request('/inbox/ack', { body: { acks: [messages[0].lease_id] } });
  assert.deepEqual((await acked.json()).acked, [messages[0].lease_id]);
});

test('the REST inbox API validates input and credentials', async () => {
  const { request } = workerFixture();
  assert.equal((await request('/inbox/pull', { key: 'test-approver', body: {} })).status, 401);
  assert.equal((await request('/inbox/pull', { body: { max_messages: 0 } })).status, 400);
  assert.equal((await request('/inbox/pull', { body: { lease_seconds: 50_000 } })).status, 400);
  assert.equal((await request('/inbox/ack', { body: {} })).status, 400);
  assert.equal((await request('/inbox/ack', { body: { releases: [{ lease_id: 'x', delay_seconds: -1 }] } })).status, 400);
  assert.equal((await request('/inbox/connect', { method: 'GET' })).status, 426);
});

test('operators can read dead letters with the approval key only', async () => {
  const { request } = workerFixture();
  assert.equal((await request('/operators/inboxes/agent-b/dead-letters', { method: 'GET' })).status, 401);
  const response = await request('/operators/inboxes/agent-b/dead-letters', { method: 'GET', key: 'test-approver' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { dead_letters: [] });
  assert.equal((await request('/operators/inboxes/agent-z/dead-letters', { method: 'GET', key: 'test-approver' })).status, 404);
});

test('the queue consumer stores inbox-mode messages instead of calling a webhook', async (t) => {
  const { env, inbox } = workerFixture();
  env.DELIVERY_MODE_AGENT_B = 'inbox';
  const webhook = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const events = [];
  const queued = message('m-1');
  await relay.default.queue({ queue: 'agent-b', messages: [{
    body: queued, attempts: 1, ack: () => events.push('ack'), retry: (o) => events.push(`retry:${o?.delaySeconds}`),
  }] }, env);
  assert.deepEqual(events, ['ack']);
  assert.equal(webhook.mock.callCount(), 0);
  const leased = await (await inbox.fetch(new Request('https://inbox.internal/pull', {
    method: 'POST', body: JSON.stringify({ max_messages: 10, lease_seconds: 60 }),
  }))).json();
  assert.equal(leased.messages[0].message.id, 'm-1');
});

test('an unknown delivery mode holds the message for an operator', async (t) => {
  const { env } = workerFixture();
  env.DELIVERY_MODE_AGENT_B = 'carrier-pigeon';
  const log = t.mock.method(console, 'error', () => {});
  const events = [];
  await relay.default.queue({ queue: 'agent-b', messages: [{
    body: message(), attempts: 1, ack: () => events.push('ack'), retry: (o) => events.push(`retry:${o?.delaySeconds}`),
  }] }, env);
  assert.deepEqual(events, ['retry:3600']);
  assert.match(log.mock.calls[0].arguments[0], /DELIVERY_MODE_AGENT_B/);
});
