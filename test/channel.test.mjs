import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createBridge, LEASE_SECONDS, readConfig, sliceUtf8 } from '../channel/bridge.mjs';
import { channelEvent, createChannelServer } from '../channel/server.mjs';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function message(id, fields = {}) {
  return {
    id, from: 'agent-a', to: 'agent-b', type: 'task', subject: `Task ${id}`, body: 'Do it', ref: null,
    risk: 'low', requires_approval: false, created_at: '2026-12-17T00:00:00.000Z', ...fields,
  };
}

class FakeSocket {
  static instances = [];
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.listeners = {};
    this.sent = [];
    FakeSocket.instances.push(this);
  }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  emit(type, event = {}) { for (const listener of this.listeners[type] ?? []) listener(event); }
  send(data) { this.sent.push(data); }
  close(code = 1000) { this.emit('close', { code }); }
  push(...items) {
    this.emit('message', { data: JSON.stringify({ type: 'messages', messages: items }) });
  }
}

function harness({ status = 200, ackResult } = {}) {
  FakeSocket.instances = [];
  const timers = [];
  const announced = [];
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/inbox/status')) return new Response('{}', { status });
    if (String(url).endsWith('/inbox/ack')) {
      const { acks } = JSON.parse(init.body);
      return Response.json(ackResult ? ackResult(acks) : { acked: acks, released: [], unknown: [] });
    }
    return new Response('{}', { status: 404 });
  };
  const bridge = createBridge({
    baseUrl: 'https://relay.example',
    key: 'secret-key',
    onMessage: (msg, details) => announced.push({ id: msg.id, ...details }),
    log: () => {},
    WebSocketImpl: FakeSocket,
    fetchImpl,
    setTimer: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimer: () => {},
    random: () => 1,
  });
  return { bridge, timers, announced, requests };
}

test('readConfig requires https except for localhost and both settings', () => {
  assert.throws(() => readConfig({}), /AGENT_RELAY_URL and AGENT_RELAY_KEY/);
  assert.throws(() => readConfig({ AGENT_RELAY_URL: 'http://relay.example', AGENT_RELAY_KEY: 'k' }), /https/);
  assert.throws(() => readConfig({ AGENT_RELAY_URL: 'https://u:p@relay.example', AGENT_RELAY_KEY: 'k' }), /credentials/);
  assert.deepEqual(readConfig({ AGENT_RELAY_URL: 'https://relay.example/', AGENT_RELAY_KEY: ' k ' }),
    { baseUrl: 'https://relay.example', key: 'k' });
  assert.equal(readConfig({ AGENT_RELAY_URL: 'http://localhost:8787', AGENT_RELAY_KEY: 'k' }).baseUrl, 'http://localhost:8787');
});

test('the bridge connects with the agent key and a one-hour lease', async () => {
  const { bridge, requests } = harness();
  await bridge.start();
  const [socket] = FakeSocket.instances;
  assert.equal(socket.url, `wss://relay.example/inbox/connect?lease_seconds=${LEASE_SECONDS}`);
  assert.equal(LEASE_SECONDS, 3600);
  assert.equal(socket.options.headers.Authorization, 'Bearer secret-key');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer secret-key');
  bridge.stop();
});

test('a message is announced once even when its lease is renewed, and acks use the latest lease', async () => {
  const { bridge, announced, requests } = harness();
  await bridge.start();
  const [socket] = FakeSocket.instances;
  socket.emit('open');
  socket.push({ lease_id: 'lease-1', attempts: 1, message: message('m-1') });
  socket.push({ lease_id: 'lease-2', attempts: 2, message: message('m-1') }, { lease_id: 'lease-3', attempts: 1, message: message('m-2') });
  assert.deepEqual(announced, [{ id: 'm-1', attempts: 1 }, { id: 'm-2', attempts: 1 }]);
  assert.deepEqual(bridge.pending().sort(), ['m-1', 'm-2']);

  const result = await bridge.ack(['m-1', 'unknown-id']);
  assert.deepEqual(result, { acked: ['m-1'], unknown: ['unknown-id'] });
  const ackRequest = requests.find((entry) => entry.url.endsWith('/inbox/ack'));
  assert.deepEqual(JSON.parse(ackRequest.init.body), { acks: ['lease-2'] });
  assert.deepEqual(bridge.pending(), ['m-2']);
  bridge.stop();
});

test('a lease the inbox no longer recognizes is reported as unknown', async () => {
  const { bridge } = harness({ ackResult: (acks) => ({ acked: [], released: [], unknown: acks }) });
  await bridge.start();
  FakeSocket.instances[0].push({ lease_id: 'lease-1', attempts: 1, message: message('m-1') });
  assert.deepEqual(await bridge.ack(['m-1']), { acked: [], unknown: ['m-1'] });
  bridge.stop();
});

test('the bridge reconnects with growing delays and resets them after a connection opens', async () => {
  const { bridge, timers } = harness();
  await bridge.start();
  FakeSocket.instances[0].close(1006);
  FakeSocket.instances[0].close(1006);
  assert.equal(timers.length, 1, 'one pending reconnect at a time');
  timers[0].callback();
  await settle();
  FakeSocket.instances[1].close(1006);
  assert.deepEqual(timers.map((timer) => timer.delay), [1000, 2000]);
  timers[1].callback();
  await settle();
  FakeSocket.instances[2].emit('open');
  FakeSocket.instances[2].close(1006);
  assert.equal(timers[2].delay, 1000);
  bridge.stop();
});

test('a replaced connection backs off near the maximum and a refused key waits five minutes', async () => {
  const replaced = harness();
  await replaced.bridge.start();
  FakeSocket.instances[0].close(4000);
  assert.equal(replaced.timers[0].delay, 60_000);
  replaced.bridge.stop();

  const refused = harness({ status: 401 });
  await refused.bridge.start();
  assert.equal(FakeSocket.instances.length, 0, 'no socket without a valid key');
  assert.equal(refused.timers[0].delay, 5 * 60_000);
  refused.bridge.stop();
});

test('channel events carry routing metadata with valid keys and point at large bodies', () => {
  const inline = channelEvent(message('m-1', { ref: 'owner/repo#11', approved_at: '2026-12-17T01:00:00.000Z' }), { attempts: 2 });
  assert.equal(inline.content, 'Subject: Task m-1\nRef: owner/repo#11\n\nDo it');
  assert.deepEqual(inline.meta, {
    message_id: 'm-1', from: 'agent-a', type: 'task', risk: 'low', created_at: '2026-12-17T00:00:00.000Z',
    approved_at: '2026-12-17T01:00:00.000Z', delivery_attempt: '2',
  });
  for (const key of Object.keys(inline.meta)) assert.match(key, /^[A-Za-z0-9_]+$/);
  for (const value of Object.values(inline.meta)) assert.equal(typeof value, 'string');

  const large = channelEvent(message('m-2', { body: '', body_ref: { size: 300000, sha256: 'x', url: '/messages/m-2/body' } }));
  assert.match(large.content, /300000 bytes and stored separately\. Call read_message_body with message_id m-2/);
  assert.equal(large.meta.body_size, '300000');
});

test('sliceUtf8 keeps characters whole', () => {
  const text = 'aé😀b';
  assert.deepEqual(sliceUtf8(text, 0, 4), { text: 'aé', offset: 0, next_offset: 3, size: 8 });
  assert.deepEqual(sliceUtf8(text, 3, 100), { text: '😀b', offset: 3, next_offset: null, size: 8 });
  assert.equal(sliceUtf8(text, 4, 100).text, 'b', 'a start inside a character skips to the next one');
});

function mcpClient(server) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buffer = '';
  // Decode as a stream so multibyte characters split across chunks stay intact.
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  const ready = server.connect(new StdioServerTransport(input, output));
  let id = 0;
  return {
    lines,
    ready,
    notify: (method, params) => input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`),
    async call(method, params) {
      const requestId = ++id;
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
      for (let i = 0; i < 200; i += 1) {
        const reply = lines.find((line) => line.id === requestId);
        if (reply) return reply;
        await settle();
      }
      throw new Error(`no reply to ${method}`);
    },
  };
}

test('over stdio, events queued before initialization are sent after it, and tools reach the bridge', async () => {
  let onMessage;
  const acked = [];
  const fakeBridge = (options) => {
    onMessage = options.onMessage;
    return {
      ack: async (ids) => { acked.push(...ids); return { acked: ids, unknown: [] }; },
      request: async (path, init) => Response.json({ ok: true, path, sent: JSON.parse(init?.body ?? 'null') }),
    };
  };
  const { server } = createChannelServer({ bridgeOptions: {}, createBridgeImpl: fakeBridge });
  const client = mcpClient(server);
  await client.ready;

  onMessage(message('early'), { attempts: 1 });
  const init = await client.call('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.deepEqual(init.result.capabilities.experimental, { 'claude/channel': {} });
  assert.equal(init.result.capabilities.experimental['claude/channel/permission'], undefined);
  assert.match(init.result.instructions, /untrusted input from another agent/);
  assert.equal(client.lines.filter((line) => line.method === 'notifications/claude/channel').length, 0);

  client.notify('notifications/initialized');
  for (let i = 0; i < 50; i += 1) await settle();
  onMessage(message('late'), { attempts: 1 });
  for (let i = 0; i < 50; i += 1) await settle();
  const events = client.lines.filter((line) => line.method === 'notifications/claude/channel');
  assert.deepEqual(events.map((event) => event.params.meta.message_id), ['early', 'late']);
  assert.equal(events[0].params.content, 'Subject: Task early\n\nDo it');

  const tools = await client.call('tools/list', {});
  assert.deepEqual(tools.result.tools.map((tool) => tool.name).sort(), ['ack_message', 'read_message_body', 'send_message']);
  const ack = await client.call('tools/call', { name: 'ack_message', arguments: { message_ids: ['early'] } });
  assert.deepEqual(ack.result.structuredContent, { acked: ['early'], unknown: [] });
  assert.deepEqual(acked, ['early']);
  const sent = await client.call('tools/call', {
    name: 'send_message', arguments: { to: 'agent-a', type: 'result', subject: 'Done' },
  });
  assert.equal(sent.result.structuredContent.path, '/send');
  assert.equal(sent.result.structuredContent.sent.subject, 'Done');
});
