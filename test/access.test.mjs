import assert from 'node:assert/strict';
import test from 'node:test';
import { accessConfig, clearAccessKeyCache, verifyAccessToken } from '../src/access.ts';
import * as relay from '../src/index.ts';
import { fakeAudit, fakeKv, fakeWorkflows } from './fakes.mjs';

const team = 'https://example-team.cloudflareaccess.com';
const audience = 'aud-tag-123';
const config = { teamDomain: team, audience };

const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function sign(claims, { kid = 'key-1', key = privateKey } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode({
    iss: team, aud: [audience], iat: now, nbf: now, exp: now + 300, ...claims,
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(signature).toString('base64url')}`;
}

function mockCerts(t, keys = [publicJwk]) {
  clearAccessKeyCache();
  return t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), `${team}/cdn-cgi/access/certs`);
    return Response.json({ keys });
  });
}

test('the Access config needs both the team domain and the audience', () => {
  assert.equal(accessConfig({}), null);
  assert.equal(accessConfig({ ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com' }), null);
  assert.deepEqual(
    accessConfig({ ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com/', ACCESS_AUD: audience }),
    config,
  );
  assert.equal(accessConfig({ ACCESS_TEAM_DOMAIN: 'evil.example/path?x', ACCESS_AUD: audience }), null);
});

test('a valid user token yields the email, and keys are cached', async (t) => {
  const certs = mockCerts(t);
  assert.deepEqual(await verifyAccessToken(await sign({ email: 'ops@example.com' }), config), {
    actor: 'ops@example.com', kind: 'user',
  });
  await verifyAccessToken(await sign({ email: 'ops@example.com' }), config);
  assert.equal(certs.mock.callCount(), 1);
});

test('a service token yields its client ID', async (t) => {
  mockCerts(t);
  assert.deepEqual(await verifyAccessToken(await sign({ common_name: 'svc.access' }), config), {
    actor: 'svc.access', kind: 'service_token',
  });
});

test('invalid tokens are refused', async (t) => {
  mockCerts(t);
  const now = Math.floor(Date.now() / 1000);
  const { privateKey: otherKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign'],
  );
  const cases = {
    'missing': null,
    'garbage': 'not.a.jwt',
    'wrong audience': await sign({ email: 'a@example.com', aud: ['other'] }),
    'wrong issuer': await sign({ email: 'a@example.com', iss: 'https://other.cloudflareaccess.com' }),
    'expired': await sign({ email: 'a@example.com', exp: now - 3600 }),
    'not yet valid': await sign({ email: 'a@example.com', nbf: now + 3600 }),
    'forged signature': await sign({ email: 'a@example.com' }, { key: otherKey }),
    'unknown key': await sign({ email: 'a@example.com' }, { kid: 'key-2' }),
    'no identity': await sign({}),
  };
  for (const [name, token] of Object.entries(cases)) {
    assert.equal(await verifyAccessToken(token, config), null, name);
  }
});

function operatorFixture() {
  const queued = [];
  const env = {
    KEY_AGENT_A: 'test-agent-a',
    APPROVAL_KEY: 'test-approver',
    ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com',
    ACCESS_AUD: audience,
    Q_AGENT_B: { send: async (message) => { queued.push(message); } },
    PROPOSALS_KV: fakeKv(),
    AUDIT: fakeAudit(),
    APPROVALS: { idFromName: (name) => name, get: () => ({ fetch: async () => Response.json({ error: 'proposal not found' }, { status: 404 }) }) },
  };
  env.APPROVAL_WORKFLOW = fakeWorkflows(env);
  const request = (path, headers = {}, method = 'POST', body) => relay.default.fetch(new Request(`https://relay.example${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
  }), env);
  return { env, queued, request };
}

test('with Access configured, operators need an Access token and the approver is recorded', async (t) => {
  mockCerts(t);
  const { env, queued, request } = operatorFixture();
  const sent = await request('/send', { Authorization: 'Bearer test-agent-a' }, 'POST', {
    to: 'agent-b', type: 'task', subject: 'Deploy', risk: 'high',
  });
  const { id } = await sent.json();

  assert.equal((await request(`/proposals/${id}/approve`, { Authorization: 'Bearer test-approver' })).status, 401);
  const forged = await sign({ email: 'ops@example.com', aud: ['other'] });
  assert.equal((await request(`/proposals/${id}/approve`, { 'Cf-Access-Jwt-Assertion': forged })).status, 401);

  const token = await sign({ email: 'ops@example.com' });
  const read = await request(`/proposals/${id}`, { 'Cf-Access-Jwt-Assertion': token }, 'GET');
  assert.equal((await read.json()).message.subject, 'Deploy');
  const approved = await request(`/proposals/${id}/approve`, { 'Cf-Access-Jwt-Assertion': token });
  assert.deepEqual(await approved.json(), { ok: true, status: 'queued', decided_by: 'ops@example.com' });
  assert.equal(queued.length, 1);
  const row = env.AUDIT.rows.find((entry) => entry.event === 'approved');
  assert.equal(row.actor, 'ops@example.com');
});

test('an unreachable Access key endpoint fails closed with 503', async (t) => {
  clearAccessKeyCache();
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network down'); });
  t.mock.method(console, 'error', () => {});
  const { request } = operatorFixture();
  const token = await sign({ email: 'ops@example.com' });
  const response = await request('/operators/inboxes/agent-b/dead-letters', { 'Cf-Access-Jwt-Assertion': token }, 'GET');
  assert.equal(response.status, 503);
});
