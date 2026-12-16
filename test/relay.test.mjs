import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as relay from '../src/index.ts';
import { fakeAudit, fakeKv, fakeWorkflows } from './fakes.mjs';

const agentKey = 'test-agent-a';
const approvalKey = 'test-approver';
const deliveryKey = 'test-delivery-b';

function fixture() {
  const queued = [];
  const objects = new Map();
  const env = {
    KEY_AGENT_A: agentKey,
    APPROVAL_KEY: approvalKey,
    Q_AGENT_B: { send: async (message) => { queued.push(message); } },
    APPROVALS: {
      idFromName: (name) => name,
      get(id) {
        if (!objects.has(id)) {
          const data = new Map();
          const state = { storage: {
            get: async (key) => data.get(key),
            put: async (key, value) => { data.set(key, value); },
            setAlarm: async () => {},
            deleteAll: async () => { data.clear(); },
          } };
          objects.set(id, new relay.Approval(state, env));
        }
        return { fetch: (url, init) => objects.get(id).fetch(new Request(url, init)) };
      },
    },
    PROPOSALS_KV: fakeKv(),
    AUDIT: fakeAudit(),
  };
  env.APPROVAL_WORKFLOW = fakeWorkflows(env);
  return { env, queued, audit: env.AUDIT.rows };
}

function request(env, path, { key = agentKey, auth = `Bearer ${key}`, body, method = 'POST' } = {}) {
  return relay.default.fetch(new Request(`https://relay.example${path}`, {
    method,
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
}

function send(env, fields = {}) {
  return request(env, '/send', {
    body: { to: 'agent-b', type: 'task', subject: 'Review status report', risk: 'low', ...fields },
  });
}

test('ordinary messages keep the existing success response and reach the queue', async () => {
  const { env, queued } = fixture();
  const response = await send(env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, id: queued[0].id });
  assert.equal(queued[0].from, 'agent-a');
});

for (const fields of [{ risk: 'high' }, { requires_approval: true }]) {
  test(`messages marked ${JSON.stringify(fields)} await one authorized approval`, async () => {
    const { env, queued } = fixture();
    const response = await send(env, fields);
    assert.equal(response.status, 202);
    const { id, status } = await response.json();
    assert.equal(status, 'proposed');
    assert.equal(queued.length, 0);

    assert.equal((await request(env, `/proposals/${id}/approve`)).status, 401);
    const proposal = await request(env, `/proposals/${id}`, { key: approvalKey, method: 'GET' });
    assert.equal(proposal.headers.get('Cache-Control'), 'no-store');
    assert.equal((await proposal.json()).message.subject, 'Review status report');
    const approve = () => request(env, `/proposals/${id}/approve`, { key: approvalKey });
    const results = await Promise.all([approve(), approve()]);
    assert.deepEqual(results.map((result) => result.status), [200, 200]);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].id, id);
    assert.equal(queued[0].requires_approval, true);
    assert.ok(queued[0].approved_at);
    assert.equal((await approve()).status, 200);
    assert.equal(queued.length, 1);
  });
}

test('a sender can check only its own proposal status', async () => {
  const { env } = fixture();
  env.KEY_AGENT_B = 'test-agent-b';
  const { id } = await (await send(env, { risk: 'high' })).json();

  const mine = await request(env, `/my-proposals/${id}`, { method: 'GET' });
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get('Cache-Control'), 'no-store');
  const status = await mine.json();
  assert.equal(status.status, 'proposed');
  assert.equal(status.approved_at, null);
  assert.ok(Date.parse(status.expires_at) > Date.now());

  assert.equal((await request(env, `/my-proposals/${id}`, { method: 'GET', key: 'test-agent-b' })).status, 404);
  assert.equal((await request(env, '/my-proposals/not-a-uuid', { method: 'GET' })).status, 404);
  await request(env, `/proposals/${id}/approve`, { key: approvalKey });
  const approved = await (await request(env, `/my-proposals/${id}`, { method: 'GET' })).json();
  assert.equal(approved.status, 'queued');
  assert.ok(approved.approved_at);
});

test('a temporary queue failure is retried by the workflow', async () => {
  const { env, queued } = fixture();
  const { id } = await (await send(env, { risk: 'high' })).json();
  const queue = env.Q_AGENT_B;
  let failures = 2;
  env.Q_AGENT_B = { send: async (message) => {
    if (failures-- > 0) throw new Error('queue unavailable');
    return queue.send(message);
  } };
  const approved = await request(env, `/proposals/${id}/approve`, { key: approvalKey });
  assert.equal(approved.status, 200);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, id);
});

test('a queue that never recovers fails the approval workflow visibly', async () => {
  const { env, queued } = fixture();
  const { id } = await (await send(env, { risk: 'high' })).json();
  env.Q_AGENT_B = { send: async () => { throw new Error('queue unavailable'); } };
  assert.equal((await request(env, `/proposals/${id}/approve`, { key: approvalKey })).status, 503);
  const proposal = await request(env, `/proposals/${id}`, { key: approvalKey, method: 'GET' });
  assert.equal((await proposal.json()).status, 'failed');
  assert.equal(queued.length, 0);
});

test('an expired proposal cannot enter the queue', async (t) => {
  t.mock.method(Date, 'now', () => 10);
  const { env, queued } = fixture();
  const response = await send(env, { risk: 'high' });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  t.mock.method(Date, 'now', () => 10 + 24 * 60 * 60 * 1000);
  assert.equal((await request(env, `/proposals/${id}/approve`, { key: approvalKey })).status, 410);
  assert.equal(queued.length, 0);
});

test('a timed-out workflow records the expiry and deletes the stored message', async () => {
  const { env, queued, audit } = fixture();
  const { id } = await (await send(env, { risk: 'high' })).json();
  await env.APPROVAL_WORKFLOW.expire(id);
  assert.equal(env.PROPOSALS_KV.data.size, 0);
  assert.equal((await request(env, `/proposals/${id}`, { key: approvalKey, method: 'GET' })).status, 410);
  assert.equal((await request(env, `/proposals/${id}/approve`, { key: approvalKey })).status, 410);
  assert.equal(queued.length, 0);
  assert.deepEqual(audit.map((row) => row.event), ['proposed', 'expired']);
});

test('an operator can reject a proposal, which then cannot be approved', async () => {
  const { env, queued, audit } = fixture();
  const { id } = await (await send(env, { risk: 'high' })).json();
  const rejected = await request(env, `/proposals/${id}/reject`, { key: approvalKey });
  assert.equal(rejected.status, 200);
  assert.deepEqual(await rejected.json(), { ok: true, status: 'rejected', decided_by: 'approval-key' });
  assert.equal((await request(env, `/proposals/${id}/reject`, { key: approvalKey })).status, 200);
  const approve = await request(env, `/proposals/${id}/approve`, { key: approvalKey });
  assert.equal(approve.status, 409);
  assert.equal(queued.length, 0);
  assert.equal(env.PROPOSALS_KV.data.size, 0);
  assert.deepEqual(audit.at(-1).event, 'rejected');
  const status = await (await request(env, `/my-proposals/${id}`, { method: 'GET' })).json();
  assert.equal(status.status, 'rejected');
});

test('an approved proposal cannot be rejected afterwards', async () => {
  const { env } = fixture();
  const { id } = await (await send(env, { risk: 'high' })).json();
  await request(env, `/proposals/${id}/approve`, { key: approvalKey });
  assert.equal((await request(env, `/proposals/${id}/reject`, { key: approvalKey })).status, 409);
});

test('proposals created before workflows stay approvable until they expire', async () => {
  const { env, queued, audit } = fixture();
  const id = '12345678-1234-4234-8234-123456789abc';
  const message = {
    id, from: 'agent-a', to: 'agent-b', type: 'task', subject: 'Legacy', body: '', ref: null,
    risk: 'high', requires_approval: true, created_at: new Date().toISOString(),
  };
  await env.APPROVALS.get(id).fetch('https://approval.internal/', { method: 'PUT', body: JSON.stringify(message) });
  const read = await request(env, `/proposals/${id}`, { key: approvalKey, method: 'GET' });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).message.subject, 'Legacy');
  assert.equal((await request(env, `/proposals/${id}/reject`, { key: approvalKey })).status, 409);
  assert.equal((await request(env, `/proposals/${id}/approve`, { key: approvalKey })).status, 200);
  assert.equal(queued[0].id, id);
  assert.equal(audit.at(-1).actor, 'approval-key');
});

test('an unknown proposal ID explains that new proposals can take a moment', async () => {
  const { env } = fixture();
  const response = await request(env, '/proposals/12345678-1234-4234-8234-123456789abc', { key: approvalKey, method: 'GET' });
  assert.equal(response.status, 404);
  assert.match((await response.json()).detail, /up to a minute/);
});

test('an oversized serialized message is rejected before reaching the queue', async () => {
  const { env, queued } = fixture();
  assert.equal((await send(env, { body: 'あ'.repeat(50_000) })).status, 413);
  assert.equal(queued.length, 0);
});

test('malformed risk or approval fields are rejected', async () => {
  const { env, queued } = fixture();
  assert.equal((await send(env, { risk: 'unknown' })).status, 400);
  assert.equal((await send(env, { requires_approval: 'false' })).status, 400);
  assert.equal(queued.length, 0);
});

test('authentication requires a Bearer credential and keeps the approver separate', async () => {
  const { env } = fixture();
  assert.equal((await request(env, '/send', { auth: agentKey })).status, 401);
  assert.equal((await request(env, '/send', { key: approvalKey })).status, 401);
  env.APPROVAL_KEY = agentKey;
  const id = '12345678-1234-4234-8234-123456789abc';
  assert.equal((await request(env, `/proposals/${id}/approve`)).status, 401);
});

test('keys may contain any non-space characters', async () => {
  const { env } = fixture();
  env.KEY_AGENT_A = 'k3y!abc#123';
  const body = { to: 'agent-b', type: 'task', subject: 'Review status report', risk: 'low' };
  assert.equal((await request(env, '/send', { key: 'k3y!abc#123', body })).status, 200);
  assert.equal((await request(env, '/send', { auth: 'Bearer k3y!abc #123' })).status, 401);
});

test('a reused delivery credential cannot send messages or approve proposals', async () => {
  const { env } = fixture();
  const id = '12345678-1234-4234-8234-123456789abc';
  env.DELIVERY_KEY_AGENT_B = approvalKey;
  assert.equal((await request(env, `/proposals/${id}/approve`, { key: approvalKey })).status, 401);
  env.DELIVERY_KEY_AGENT_B = agentKey;
  assert.equal((await send(env)).status, 401);
});

function batch(events, fields = {}, attempts = 1) {
  return { queue: "agent-b", messages: [{
    body: { id: 'message-id', to: 'agent-b', subject: 'Status report', requires_approval: false, ...fields },
    attempts,
    ack: () => events.push('ack'),
    retry: (options) => events.push(`retry:${options?.delaySeconds}`),
  }] };
}

const deliveryEnv = {
  WEBHOOK_AGENT_B: 'https://agent-b.example/receive',
  DELIVERY_KEY_AGENT_B: deliveryKey,
};

test('the queue handler acknowledges only after successful webhook delivery', async (t) => {
  const events = [];
  const deliver = t.mock.method(globalThis, 'fetch', async (url, options) => {
    events.push('deliver');
    assert.equal(String(url), deliveryEnv.WEBHOOK_AGENT_B);
    assert.equal(options.headers.Authorization, `Bearer ${deliveryKey}`);
    assert.equal(options.headers['Idempotency-Key'], 'message-id');
    assert.equal(options.redirect, 'manual');
    assert.equal(JSON.parse(options.body).subject, 'Status report');
    return new Response(null, { status: 204 });
  });
  await relay.default.queue(batch(events), deliveryEnv);
  assert.equal(deliver.mock.callCount(), 1);
  assert.deepEqual(events, ['deliver', 'ack']);
});

test('temporary webhook failures leave the message eligible for retry', async (t) => {
  const events = [];
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await relay.default.queue(batch(events), deliveryEnv);
  assert.deepEqual(events, ['retry:30']);
});

test('repeated webhook failures back off exponentially up to the queue limit', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network down'); });
  const delays = [];
  for (const attempts of [1, 2, 3, 6, 20]) {
    const events = [];
    await relay.default.queue(batch(events, {}, attempts), deliveryEnv);
    delays.push(events[0]);
  }
  assert.deepEqual(delays, ['retry:30', 'retry:60', 'retry:120', 'retry:960', 'retry:43200']);
});

test('a webhook redirect is retried without following the location', async (t) => {
  const events = [];
  const deliver = t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://other.example'));
  await relay.default.queue(batch(events), deliveryEnv);
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal(deliver.mock.calls[0].arguments[1].redirect, 'manual');
  assert.deepEqual(events, ['retry:30']);
});

test('the queue handler requires approval metadata for marked messages', async (t) => {
  const events = [];
  const log = t.mock.method(console, 'error', () => {});
  const deliver = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  await relay.default.queue(batch(events, { requires_approval: true }), deliveryEnv);
  assert.equal(deliver.mock.callCount(), 0);
  assert.deepEqual(events, ['retry:3600']);
  assert.match(log.mock.calls[0].arguments[0], /approval is required/);
});

for (const [name, env, reason] of [
  ['an HTTP endpoint', { ...deliveryEnv, WEBHOOK_AGENT_B: 'http://agent-b.example' }, /must use HTTPS/],
  ['a missing endpoint', { DELIVERY_KEY_AGENT_B: deliveryKey }, /WEBHOOK_AGENT_B is not set/],
  ['an invalid endpoint', { ...deliveryEnv, WEBHOOK_AGENT_B: 'not a url' }, /not a valid URL/],
  ['a missing delivery key', { WEBHOOK_AGENT_B: deliveryEnv.WEBHOOK_AGENT_B }, /DELIVERY_KEY_AGENT_B is not set/],
]) {
  test(`the queue handler logs and holds messages for ${name}`, async (t) => {
    const events = [];
    const log = t.mock.method(console, 'error', () => {});
    const deliver = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    await relay.default.queue(batch(events), env);
    assert.equal(deliver.mock.callCount(), 0);
    assert.deepEqual(events, ['retry:3600']);
    assert.match(log.mock.calls[0].arguments[0], reason);
    assert.doesNotMatch(log.mock.calls[0].arguments[0], new RegExp(deliveryKey));
  });
}

test('documented queues cover every queue in the public deploy configuration', async () => {
  const [config, readme] = await Promise.all([
    readFile(new URL('../wrangler.toml', import.meta.url), 'utf8'),
    readFile(new URL('../README.md', import.meta.url), 'utf8'),
  ]);
  const configured = new Set([...config.matchAll(/^(?:queue|dead_letter_queue) = "([^"]+)"$/gm)].map((match) => match[1]));
  const documented = new Set([...readme.matchAll(/wrangler queues create ([\w-]+)/g)].map((match) => match[1]));
  assert.deepEqual(configured, documented);
});
