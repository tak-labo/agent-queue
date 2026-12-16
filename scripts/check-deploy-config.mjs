#!/usr/bin/env node
// Runs before `npm run deploy`: refuses to deploy without a complete wrangler.deploy.toml.
import { existsSync, readFileSync } from 'node:fs';
import { DEPLOY_CONFIG, deployConfigProblems } from './deploy-config.mjs';

if (!existsSync(DEPLOY_CONFIG)) {
  console.error(`${DEPLOY_CONFIG} is missing. Create the resources and the file with: npm run provision -- --apply`);
  process.exit(1);
}
const problems = deployConfigProblems(readFileSync(DEPLOY_CONFIG, 'utf8'), readFileSync('wrangler.toml', 'utf8'));
if (problems.length) {
  console.error(`${DEPLOY_CONFIG} is not ready:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  process.exit(1);
}
console.log(`${DEPLOY_CONFIG} is complete.`);
