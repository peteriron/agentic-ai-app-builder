import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEY_FILE, compactLog, packContext } from '../src/util.mjs';
import { run } from '../src/exec.mjs';
import { dropWorktree, ensureWorktree, git, initRepo } from '../src/git.mjs';
import { loadRole } from '../src/runner.mjs';
import { SCHEMAS } from '../src/schemas.mjs';

test('compactLog keeps the failure and drops the noise', () => {
  const log = [...Array(3000)].map((_, i) => (i === 1500 ? 'AssertionError: expected 3, got 4' : `ok line ${i}`)).join('\n');
  const out = compactLog(log, 2000); assert.ok(out.length < 3000); assert.match(out, /expected 3, got 4/); assert.match(out, /line 2999/);
});
test('packContext trims optional sections and never required ones', () => {
  const out = packContext([{ title: 'Big', body: 'x'.repeat(9000) }, { title: 'Story', body: 'y'.repeat(3000), required: true }], 5000);
  assert.ok(out.length <= 5100); assert.ok(out.includes('y'.repeat(3000))); assert.match(out, /trimmed/);
});
test('stories that start and finish together do not break each other\'s worktrees', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-test-')); const app = path.join(dir, 'app'); await initRepo(app);
  const all = (fn) => Promise.all([...Array(8)].map((_, i) => fn(app, path.join(dir, `S${i}`), `story/S${i}`)));
  for (let round = 0; round < 3; round++) { await all(ensureWorktree); assert.equal((await git(app, 'worktree', 'list')).split('\n').length, 9); await all(dropWorktree); }
  assert.equal(await git(app, 'branch', '--list', 'story/*'), ''); fs.rmSync(dir, { recursive: true });
});
test('every role has settings and a schema', () => {
  for (const role of Object.keys(SCHEMAS)) { const r = loadRole(role); assert.ok(r.model && r.effort && r.maxUsd > 0 && r.tools.length, role); }
});
test('the sandbox blocks outside writes, secrets and the network', { skip: process.platform !== 'darwin' }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-'));
  const target = path.join(process.cwd(), 'sandbox-escape.txt');
  assert.equal((await run('echo hi > in.txt', { cwd })).ok, true);
  assert.equal((await run(`echo hi > ${JSON.stringify(target)}`, { cwd })).ok, false); assert.equal(fs.existsSync(target), false);
  assert.equal((await run('ls ~/.claude', { cwd })).ok, false);
  assert.equal((await run('curl -sS -m 5 https://registry.npmjs.org/', { cwd })).ok, false);
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true }); if (!fs.existsSync(KEY_FILE)) fs.writeFileSync(KEY_FILE, '', { mode: 0o600 });
  assert.equal((await run(`cat ${JSON.stringify(KEY_FILE)}`, { cwd })).ok, false);
  process.env.MY_TOKEN = 'secret'; assert.doesNotMatch((await run('env', { cwd })).output, /MY_TOKEN/);
  fs.rmSync(cwd, { recursive: true });
});
