import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readBodyChunk, utf8Slice } from '../src/bodies.ts';
import * as relay from '../src/index.ts';
import { fakeAudit, fakeKv, fakeR2, fakeWorkflows } from './fakes.mjs';

const keys = { a: 'test-agent-a', b: 'test-agent-b', approver: 'test-approver', deliveryA: 'delivery-a', deliveryB: 'delivery-b' };

function fixture() {
  const queued = [];
  const env = {
    KEY_AGENT_A: keys.a,
    KEY_AGENT_B: keys.b,
    APPROVAL_KEY: keys.approver,
    DELIVERY_KEY_AGENT_A: keys.deliveryA,
    DELIVERY_KEY_AGENT_B: keys.deliveryB,
    Q_AGENT_A: { send: async (message) => { queued.push(message); } },
    Q_AGENT_B: { send: async (message) => { queued.push(message); } },
    BODIES: fakeR2(),
    PROPOSALS_KV: fakeKv(),
    AUDIT: fakeAudit(),
    APPROVALS: { idFromName: (name) => name, get: () => ({ fetch: async () => Response.json({ error: 'proposal not found' }, { status: 404 }) }) },
  };
  env.APPROVAL_WORKFLOW = fakeWorkflows(env);
  const request = (path, { key = keys.a, body, method = 'POST' } = {}) => relay.default.fetch(new Request(`https://relay.example${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const send = (fields) => request('/send', { body: { to: 'agent-b', type: 'task', subject: 'Report', ...fields } });
  return { env, queued, request, send };
}

const large = 'あいう😀'.repeat(20_000); // 260,000 UTF-8 bytes, multibyte throughout
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('small messages keep their body inline', async () => {
  const { env, queued, send } = fixture();
  assert.equal((await send({ body: 'short' })).status, 200);
  assert.equal(queued[0].body, 'short');
  assert.equal(queued[0].body_ref, undefined);
  assert.equal(env.BODIES.objects.size, 0);
});

test('a body too large for the queue moves to R2 with a reference', async () => {
  const { env, queued, send } = fixture();
  const response = await send({ body: large });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  assert.equal(queued[0].body, '');
  assert.deepEqual(queued[0].body_ref, {
    size: Buffer.byteLength(large), sha256: sha256(large), url: `/messages/${id}/body`,
  });
  assert.ok(env.BODIES.objects.has(`bodies/${id}`));
});

test('bodies over 5 MiB, oversized other fields and missing R2 are refused', async () => {
  const { env, send } = fixture();
  assert.equal((await send({ body: 'x'.repeat(5 * 1024 * 1024 + 1) })).status, 413);
  assert.equal((await send({ body: 'x', ref: 'r'.repeat(130_000) })).status, 413);
  delete env.BODIES;
  assert.equal((await send({ body: large })).status, 413);
});

test('a failed enqueue deletes the stored body', async () => {
  const { env, send } = fixture();
  env.Q_AGENT_B = { send: async () => { throw new Error('queue unavailable'); } };
  assert.equal((await send({ body: large })).status, 503);
  assert.equal(env.BODIES.objects.size, 0);
});

test('only the sender, the recipient and the recipient delivery key can read a body', async () => {
  const { env, send, request } = fixture();
  env.KEY_AGENT_A = keys.a;
  const { id } = await (await send({ body: large })).json();
  const read = (key) => request(`/messages/${id}/body`, { key, method: 'GET' });

  for (const key of [keys.a, keys.b, keys.deliveryB]) {
    const response = await read(key);
    assert.equal(response.status, 200, key);
    assert.equal(response.headers.get('X-Content-SHA256'), sha256(large));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(await response.text(), large);
  }
  assert.equal((await read(keys.deliveryA)).status, 404, 'another recipient delivery key');
  assert.equal((await read(keys.approver)).status, 401, 'operators use /proposals/<id>/body');
  assert.equal((await read('nope')).status, 401);
  assert.equal((await request('/messages/not-a-uuid/body', { method: 'GET' })).status, 404);
});

test('operators can read a proposed body, and rejection deletes it', async () => {
  const { env, send, request } = fixture();
  const { id } = await (await send({ body: large, risk: 'high' })).json();
  const body = await request(`/proposals/${id}/body`, { key: keys.approver, method: 'GET' });
  assert.equal(body.status, 200);
  assert.equal(await body.text(), large);
  assert.equal((await request(`/proposals/${id}/body`, { key: keys.a, method: 'GET' })).status, 401);
  const proposal = await (await request(`/proposals/${id}`, { key: keys.approver, method: 'GET' })).json();
  assert.equal(proposal.message.body_ref.size, Buffer.byteLength(large));

  await request(`/proposals/${id}/reject`, { key: keys.approver });
  assert.equal(env.BODIES.objects.size, 0);
  assert.equal((await request(`/proposals/${id}/body`, { key: keys.approver, method: 'GET' })).status, 404);
});

test('an expired proposal deletes its body, and approval keeps it', async () => {
  const { env, send, request, queued } = fixture();
  const expiring = await (await send({ body: large, risk: 'high' })).json();
  await env.APPROVAL_WORKFLOW.expire(expiring.id);
  assert.equal(env.BODIES.objects.has(`bodies/${expiring.id}`), false);

  const approved = await (await send({ body: large, risk: 'high' })).json();
  await request(`/proposals/${approved.id}/approve`, { key: keys.approver });
  assert.ok(env.BODIES.objects.has(`bodies/${approved.id}`));
  assert.equal(queued.at(-1).body_ref.sha256, sha256(large));
});

test('chunked reads cut only on UTF-8 boundaries and reassemble the body', async () => {
  const { env, send } = fixture();
  const { id } = await (await send({ body: large })).json();
  let offset = 0;
  let text = '';
  for (let reads = 0; offset !== null; reads += 1) {
    assert.ok(reads < 1_000, 'terminates');
    const chunk = await readBodyChunk(env, 'agent-b', id, offset, 1_001);
    assert.ok(!chunk.text.includes('�'), 'no broken characters');
    text += chunk.text;
    offset = chunk.next_offset;
  }
  assert.equal(text, large);
  assert.equal(await readBodyChunk(env, 'agent-a', id, 10 ** 9, 1_000).then((chunk) => chunk.next_offset), null);
  assert.equal(await readBodyChunk(env, 'agent-c', id, 0, 1_000), null);
});

test('utf8Slice skips leading continuation bytes and trims a split character', () => {
  const bytes = new TextEncoder().encode('aé😀');
  assert.deepEqual(utf8Slice(bytes, 4), { start: 0, end: 3 });
  assert.deepEqual(utf8Slice(bytes.subarray(2), 10), { start: 1, end: 5 });
  assert.deepEqual(utf8Slice(bytes.subarray(4), 10), { start: 3, end: 3 });
});
