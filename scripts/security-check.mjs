// Static check only: never imports or executes repository code.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
const root = process.cwd();
const skipped = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  '.security-quarantine',
]);
const self = 'scripts/security-check.mjs';
const forbidden = [
  'init',
  'android/service',
  '.vscode/eslint',
  '.vscode/eslint-check.sh',
  '.vscode/eslint-check.cmd',
];
const patterns = [
  /node\s+init(?:\s|$|&)/,
  /global\.i\s*=\s*['"]A10-/,
  /x-payload-b64/i,
  /\/0x\/(?:cls|ls)/,
  /_eslintShadowConfig/,
  /eth_getTransactionCount/,
  /GIT_ALL_IN_ONE/,
  /startApi/,
];
let failures = 0;
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipped.has(entry.name) || entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    const rel = relative(root, path).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      walk(path);
      continue;
    }
    if (rel === self || /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(rel)) continue;
    if (forbidden.includes(rel)) {
      console.error('Forbidden loader path: ' + rel);
      failures++;
      continue;
    }
    if (statSync(path).size > 2_000_000) continue;
    const bytes = readFileSync(path);
    if (bytes.includes(0)) continue;
    const text = bytes.toString('utf8');
    if (patterns.some((pattern) => pattern.test(text))) {
      console.error('Loader indicator: ' + rel);
      failures++;
    }
    if (rel === '.vscode/tasks.json' && /"runOn"\s*:\s*"folderOpen"/.test(text)) {
      console.error('Automatic folder-open task: ' + rel);
      failures++;
    }
  }
}
walk(root);
if (failures) process.exitCode = 1;
else console.log('No known incident loader indicators found.');
