import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { deployConfigProblems, renderDeployConfig, tables } from '../scripts/deploy-config.mjs';
import { DEFAULT_VARS, mergeVars, parseArgs, parseJson, RESOURCES } from '../scripts/provision.mjs';

const base = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
const ids = {
  d1: { AUDIT: '00000000-0000-4000-8000-000000000000' },
  kv: { PROPOSALS_KV: 'a'.repeat(32), OAUTH_KV: 'b'.repeat(32) },
};

const blocks = (text, header) => tables(text).filter((table) => table.header === header);

test('wrangler.toml stays free of account IDs and [vars]', () => {
  assert.equal(blocks(base, '[vars]').length, 0);
  assert.doesNotMatch(base, /^\s*(database_id|id|account_id)\s*=/m);
});

test('the provisioning script covers every queue, D1, KV and R2 binding in wrangler.toml', () => {
  const names = (header, key) => blocks(base, header).map(({ lines }) => lines.join('\n').match(new RegExp(`${key} = "([^"]+)"`))[1]);
  const queues = [...names('[[queues.producers]]', 'queue'), ...names('[[queues.consumers]]', 'dead_letter_queue')];
  assert.deepEqual([...new Set(queues)].sort(), [...RESOURCES.queues].sort());
  assert.deepEqual(names('[[d1_databases]]', 'binding'), [RESOURCES.d1.binding]);
  assert.deepEqual(names('[[d1_databases]]', 'database_name'), [RESOURCES.d1.name]);
  assert.deepEqual(names('[[kv_namespaces]]', 'binding').sort(), RESOURCES.kv.map(({ binding }) => binding).sort());
  assert.deepEqual(names('[[r2_buckets]]', 'bucket_name'), [RESOURCES.r2.bucket]);
});

test('the deploy config adds the IDs and vars and passes the check', () => {
  const config = renderDeployConfig(base, ids, { ...DEFAULT_VARS, MCP_RESOURCE: 'https://agent-relay.example.workers.dev/mcp' });
  assert.deepEqual(deployConfigProblems(config, base), []);
  assert.match(config, /\[\[d1_databases\]\]\ndatabase_id = "00000000-0000-4000-8000-000000000000"\nbinding = "AUDIT"/);
  assert.match(config, new RegExp(`\\[\\[kv_namespaces\\]\\]\\nid = "${'a'.repeat(32)}"\\nbinding = "PROPOSALS_KV"`));
  assert.match(config, /\[vars\]\nDELIVERY_MODE_AGENT_A = "inbox"\nDELIVERY_MODE_AGENT_B = "inbox"\nMCP_RESOURCE = /);
  assert.match(config, /Do not commit/);
});

test('a missing ID, a changed wrangler.toml or a bad var blocks the deploy', () => {
  const noKv = renderDeployConfig(base, { d1: ids.d1, kv: { PROPOSALS_KV: ids.kv.PROPOSALS_KV } }, DEFAULT_VARS);
  assert.deepEqual(deployConfigProblems(noKv, base), ['KV binding OAUTH_KV has no id; Wrangler would create a namespace on deploy']);
  const noD1 = renderDeployConfig(base, { kv: ids.kv }, DEFAULT_VARS);
  assert.match(deployConfigProblems(noD1, base).join(), /D1 binding AUDIT has no database_id/);

  const config = renderDeployConfig(base, ids, DEFAULT_VARS);
  assert.match(deployConfigProblems(config, `${base}\n# edited\n`).join(), /wrangler.toml changed/);
  assert.match(deployConfigProblems(config.replace(/^# Generated from.*$/m, ''), base).join(), /not generated/);

  const badMode = renderDeployConfig(base, ids, { DELIVERY_MODE_AGENT_A: 'inbox' });
  assert.match(deployConfigProblems(badMode, base).join(), /DELIVERY_MODE_AGENT_B must be/);
  const badMcp = renderDeployConfig(base, ids, { ...DEFAULT_VARS, MCP_RESOURCE: 'http://x/mcp' });
  assert.match(deployConfigProblems(badMcp, base).join(), /MCP_RESOURCE/);
});

test('rerunning keeps vars added by hand and lets flags override them', () => {
  const previous = renderDeployConfig(base, ids, {
    DELIVERY_MODE_AGENT_A: 'webhook', DELIVERY_MODE_AGENT_B: 'inbox', ACCESS_AUD: 'aud "tag"',
    MCP_RESOURCE: 'https://old.example/mcp',
  });
  assert.deepEqual(mergeVars(previous, { mcpResource: 'https://new.example/mcp' }), {
    DELIVERY_MODE_AGENT_A: 'webhook', DELIVERY_MODE_AGENT_B: 'inbox', ACCESS_AUD: 'aud "tag"',
    MCP_RESOURCE: 'https://new.example/mcp',
  });
  assert.deepEqual(mergeVars(''), DEFAULT_VARS);
  // Rendering the same inputs again gives the same file, so a rerun changes nothing.
  assert.equal(renderDeployConfig(base, ids, mergeVars(previous)), previous);
});

test('the provisioning script is a dry run unless asked, and validates its options', () => {
  assert.deepEqual(parseArgs([]), { apply: false, mcpResource: undefined });
  assert.equal(parseArgs(['--apply']).apply, true);
  assert.equal(parseArgs(['--apply', '--dry-run']).apply, false);
  assert.equal(parseArgs(['--mcp-resource', 'https://a.example/mcp']).mcpResource, 'https://a.example/mcp');
  assert.throws(() => parseArgs(['--mcp-resource', 'https://a.example/']), /mcp-resource/);
  assert.throws(() => parseArgs(['--force']), /unknown option/);
});

test('wrangler JSON output is read past any leading text', () => {
  assert.deepEqual(parseJson('warning: something\n[{"id":"x","title":"t"}]\n'), [{ id: 'x', title: 't' }]);
  assert.deepEqual(parseJson('{"uuid":"u"}'), { uuid: 'u' });
  assert.throws(() => parseJson('nothing here'));
});
