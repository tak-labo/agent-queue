#!/usr/bin/env node
/**
 * Creates the Cloudflare resources agent-relay needs, in order, and writes
 * wrangler.deploy.toml with their IDs. Safe to run again: anything that exists
 * is left alone. Without --apply it only reads the account and prints the plan.
 *
 *   npm run provision                         # dry run: show what would happen
 *   npm run provision -- --apply              # create what is missing, write the config, migrate D1
 *   npm run provision -- --apply --mcp-resource https://agent-relay.<subdomain>.workers.dev/mcp
 *
 * It never sets secrets and never deploys.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEPLOY_CONFIG, deployConfigProblems, renderDeployConfig, tables } from './deploy-config.mjs';

export const RESOURCES = {
  queues: ['agent-a', 'agent-b', 'agent-a-dead-letter', 'agent-b-dead-letter'],
  d1: { binding: 'AUDIT', name: 'agent-relay-audit' },
  kv: [
    { binding: 'PROPOSALS_KV', title: 'agent-relay-proposals' },
    { binding: 'OAUTH_KV', title: 'agent-relay-oauth' },
  ],
  r2: { bucket: 'agent-relay-bodies', rule: 'expire-bodies', prefix: 'bodies/', days: 7 },
};
export const DEFAULT_VARS = { DELIVERY_MODE_AGENT_A: 'inbox', DELIVERY_MODE_AGENT_B: 'inbox' };

const NOT_FOUND = /does not exist|couldn't find|could not find|not found|\[code: 1000[67]\]/i;

export function parseArgs(argv) {
  const options = { apply: false, mcpResource: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') options.apply = true;
    else if (argv[i] === '--dry-run') options.apply = false;
    else if (argv[i] === '--mcp-resource') options.mcpResource = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (options.mcpResource !== undefined && !/^https:\/\/[^/]+\/mcp$/.test(options.mcpResource ?? '')) {
    throw new Error('--mcp-resource must look like https://agent-relay.<subdomain>.workers.dev/mcp');
  }
  return options;
}

/** Existing [vars] are kept so a rerun does not drop settings; defaults fill gaps; flags win. */
export function mergeVars(existingDeployText, { mcpResource } = {}) {
  const vars = { ...DEFAULT_VARS };
  const section = tables(existingDeployText ?? '').find(({ header }) => header === '[vars]');
  for (const line of section?.lines.slice(1) ?? []) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*("(?:[^"\\]|\\.)*")\s*$/.exec(line);
    if (match) vars[match[1]] = JSON.parse(match[2]);
  }
  if (mcpResource) vars.MCP_RESOURCE = mcpResource;
  return vars;
}

/** The first JSON value in wrangler output, ignoring anything printed around it. */
export function parseJson(text) {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in output');
  return JSON.parse(text.slice(start));
}

function wrangler(args, { inherit = false } = {}) {
  const bin = fileURLToPath(new URL('../node_modules/.bin/wrangler', import.meta.url));
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' },
    stdio: inherit ? 'inherit' : 'pipe',
  });
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** true when present, false when missing; throws on anything else so nothing is created blindly. */
function exists(args, what) {
  const { ok, out } = wrangler(args);
  if (ok) return true;
  if (NOT_FOUND.test(out)) return false;
  throw new Error(`could not check ${what}:\n${out.trim()}`);
}

function lookupD1() {
  const { ok, out } = wrangler(['d1', 'info', RESOURCES.d1.name, '--json']);
  if (!ok) {
    if (NOT_FOUND.test(out)) return null;
    throw new Error(`could not check D1 ${RESOURCES.d1.name}:\n${out.trim()}`);
  }
  const info = parseJson(out);
  return info.uuid ?? info.database_id ?? info.id ?? null;
}

function lookupKv() {
  const { ok, out } = wrangler(['kv', 'namespace', 'list']);
  if (!ok) throw new Error(`could not list KV namespaces:\n${out.trim()}`);
  const namespaces = parseJson(out);
  return Object.fromEntries(RESOURCES.kv.map(({ binding, title }) => [binding, namespaces.find((ns) => ns.title === title)?.id ?? null]));
}

function lifecycleRuleExists() {
  const { ok, out } = wrangler(['r2', 'bucket', 'lifecycle', 'list', RESOURCES.r2.bucket]);
  if (!ok) throw new Error(`could not list lifecycle rules:\n${out.trim()}`);
  return out.includes(RESOURCES.r2.rule);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const mode = options.apply ? 'APPLY' : 'DRY RUN (nothing is created; add --apply to create)';
  console.log(`agent-relay provisioning: ${mode}\n`);

  const whoami = wrangler(['whoami']);
  const authenticated = whoami.ok && !/not authenticated/i.test(whoami.out);
  if (!authenticated) {
    console.log('Wrangler is not authenticated. Run `npx wrangler login` or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (see docs/deploy.md).');
    if (options.apply) process.exit(1);
    console.log('Showing the full plan without checking the account:\n');
  }

  const steps = [];
  const plan = (state, description, command) => {
    steps.push({ state, description, command });
    console.log(`${state.padEnd(8)} ${description}${state === 'create' || state === 'run' ? `\n         $ wrangler ${command.join(' ')}` : ''}`);
  };
  const run = (command) => {
    if (!options.apply) return;
    const { ok, out } = wrangler(command);
    if (!ok) throw new Error(`wrangler ${command.join(' ')} failed:\n${out.trim()}`);
  };
  const check = (fn) => (authenticated ? fn() : false);

  console.log('1. Queues');
  for (const queue of RESOURCES.queues) {
    const command = ['queues', 'create', queue];
    if (check(() => exists(['queues', 'info', queue], `queue ${queue}`))) plan('exists', `queue ${queue}`);
    else { plan('create', `queue ${queue}`, command); run(command); }
  }

  console.log('2. D1 database');
  let d1Id = check(lookupD1) || null;
  if (d1Id) plan('exists', `D1 ${RESOURCES.d1.name} (${d1Id})`);
  else {
    const command = ['d1', 'create', RESOURCES.d1.name];
    plan('create', `D1 ${RESOURCES.d1.name}`, command);
    run(command);
    if (options.apply) d1Id = lookupD1();
  }

  console.log('3. KV namespaces');
  let kvIds = authenticated ? lookupKv() : {};
  for (const { binding, title } of RESOURCES.kv) {
    if (kvIds[binding]) plan('exists', `KV ${title} for ${binding} (${kvIds[binding]})`);
    else { const command = ['kv', 'namespace', 'create', title]; plan('create', `KV ${title} for ${binding}`, command); run(command); }
  }
  if (options.apply) kvIds = lookupKv();

  console.log('4. R2 bucket and lifecycle rule');
  const { bucket, rule, prefix, days } = RESOURCES.r2;
  const bucketExists = check(() => exists(['r2', 'bucket', 'info', bucket], `R2 bucket ${bucket}`));
  if (bucketExists) plan('exists', `R2 bucket ${bucket}`);
  else { const command = ['r2', 'bucket', 'create', bucket]; plan('create', `R2 bucket ${bucket}`, command); run(command); }
  const ruleCommand = ['r2', 'bucket', 'lifecycle', 'add', bucket, rule, prefix, '--expire-days', String(days), '--force'];
  if (bucketExists && check(lifecycleRuleExists)) plan('exists', `lifecycle rule ${rule} (${prefix}, ${days} days)`);
  else { plan('create', `lifecycle rule ${rule} (${prefix}, ${days} days)`, ruleCommand); run(ruleCommand); }

  console.log(`5. ${DEPLOY_CONFIG}`);
  const base = readFileSync('wrangler.toml', 'utf8');
  const previous = existsSync(DEPLOY_CONFIG) ? readFileSync(DEPLOY_CONFIG, 'utf8') : '';
  const vars = mergeVars(previous, options);
  const ids = { d1: { [RESOURCES.d1.binding]: d1Id }, kv: kvIds };
  const known = Boolean(d1Id) && RESOURCES.kv.every(({ binding }) => kvIds[binding]);
  if (known) {
    const next = renderDeployConfig(base, ids, vars);
    const problems = deployConfigProblems(next, base);
    if (previous === next) plan('exists', `${DEPLOY_CONFIG} is up to date`);
    else {
      plan('write', `${DEPLOY_CONFIG} with the D1 and KV IDs and [vars] ${Object.keys(vars).join(', ')}`);
      if (options.apply) writeFileSync(DEPLOY_CONFIG, next);
    }
    if (problems.length) console.log(`         note: ${problems.join('; ')}`);
  } else {
    plan('write', `${DEPLOY_CONFIG} once the IDs are known, with [vars] ${Object.keys(vars).join(', ')}`);
  }
  if (!vars.MCP_RESOURCE) console.log('         MCP stays off until you rerun with --mcp-resource https://agent-relay.<subdomain>.workers.dev/mcp');

  console.log('6. D1 migrations');
  const migrate = ['d1', 'migrations', 'apply', RESOURCES.d1.name, '--remote', '-c', DEPLOY_CONFIG];
  plan('run', 'apply pending migrations (already applied ones are skipped)', migrate);
  if (options.apply) {
    const { ok } = wrangler(migrate, { inherit: true });
    if (!ok) throw new Error('D1 migrations failed');
  }

  console.log('\nNot done by this script: secrets (wrangler secret put ... -c wrangler.deploy.toml) and npm run deploy. See docs/deploy.md.');
  return steps;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`\nprovision stopped: ${error.message}`);
    process.exit(1);
  });
}
