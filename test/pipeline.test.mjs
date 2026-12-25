// End-to-end runs of the real controller, git, sandbox and deploy code. Only the model is replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)); const bin = path.join(here, '..', 'bin', 'factory.mjs');
function factory(t, scenario = '', config = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-test-')); const products = path.join(dir, 'products');
  const env = { ...process.env, FACTORY_PRODUCTS: products, FACTORY_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), FAKE_DIR: dir, FAKE_SCENARIO: scenario, FACTORY_CONFIG: JSON.stringify({ monitor: { intervalSeconds: 0.3, unhealthyAfter: 3 }, ...config }), ...extra };
  const children = new Set();
  const start = (...args) => { const c = spawn(process.execPath, [bin, ...args], { env }); children.add(c); c.text = ''; for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { c.text += d; }); c.done = new Promise((r) => c.on('close', (code) => { children.delete(c); r({ code, text: c.text }); })); return c; };
  t.after(async () => { for (const c of children) c.kill('SIGTERM'); await Promise.all([...children].map((c) => c.done)); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, products, start, cli: (...args) => start(...args).done,
    state: (slug = 'demo') => JSON.parse(fs.readFileSync(path.join(products, slug, 'product.json'))),
    read: (...p) => fs.readFileSync(path.join(products, 'demo', ...p), 'utf8'),
    calls: () => fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}
async function until(fn, what, ms = 40000) {
  const end = Date.now() + ms; let error;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { error = e; } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for ${what}${error ? `: ${error.message}` : ''}`);
}
const make = (f, ...extra) => f.cli('new', 'demo', '--text', 'Build a demo', ...extra);

test('requirements go all the way to a live app, with context handed over in files', async (t) => {
  const f = factory(t); await make(f, '--auto');
  const r = await f.cli('run', '--once', '--port', '0');
  assert.equal(r.code, 0, r.text);
  const s = f.state(); assert.equal(s.stage, 'monitor', s.needs); assert.ok(s.stories.every((x) => x.status === 'done'));
  const calls = f.calls(); const alpha = calls.find((c) => c.prompt.includes('# S2 Alpha')); const beta = calls.find((c) => c.prompt.includes('# S3 Beta'));
  assert.match(alpha.prompt, /HANDOFF-S1/); assert.doesNotMatch(alpha.prompt, /HANDOFF-S3|# S3 Beta/);
  assert.notEqual(alpha.cwd, beta.cwd, 'parallel stories use separate worktrees');
  assert.ok(Math.abs(alpha.at - beta.at) < 1500, 'independent stories start together');
  assert.match(f.read('STATUS.md'), /\$0\.10 of \$15/); assert.match(fs.readFileSync(path.join(f.products, 'MASTER.md'), 'utf8'), /demo/);
  assert.equal(calls.filter((c) => c.role === 'quality').length, 1, 'clean reviewers are not re-run after release files');
  const events = f.read('events.jsonl').trim().split('\n').map((l) => JSON.parse(l)); const start = events.find((e) => e.message === 'builder started on S2');
  assert.ok(start.sent.includes('Hand-offs from finished stories') && start.sent.includes('Your story')); assert.equal(events.find((e) => e.message === 'builder finished on S2: ok' && e.runId === start.runId).returned, 'Built');
});

test('a failed check, a merge conflict and a review finding are each repaired', async (t) => {
  const f = factory(t, 'bad-test,conflict,finding'); await make(f, '--auto');
  const r = await f.cli('run', '--once', '--port', '0');
  const s = f.state(); assert.equal(s.stage, 'monitor', `${s.needs}\n${r.text}`);
  const fixes = f.calls().filter((c) => c.role === 'fixer');
  assert.ok(fixes.some((c) => c.prompt.includes('test command failed'))); assert.ok(fixes.some((c) => c.prompt.includes('src/shared.js')));
  assert.match(f.read('app', 'src', 'shared.js'), /'S2', 'S3'/);
  assert.ok(s.stories.some((x) => x.title.startsWith('Fix quality findings') && x.status === 'done'));
  assert.equal(f.calls().filter((c) => c.role === 'compliance').length, 1, 'a reviewer with nothing open is not re-run');
  assert.match(f.read('BACKLOG.md'), /Nit/);
});

test('a production crash is diagnosed, fixed and released again', async (t) => {
  const f = factory(t, 'crash'); await make(f, '--auto'); f.start('run', '--port', '0');
  const url = await until(() => f.state().stage === 'monitor' && f.state().deploy.url, 'first release');
  await fetch(new URL('/boom', url)).catch(() => {});
  await until(() => f.state().releases.length === 2 && f.state().stage === 'monitor', 'second release');
  assert.match(f.read('incidents', 'INC-1.md'), /kaboom[\s\S]*boom route throws/);
  assert.equal((await fetch(new URL('/boom', f.state().deploy.url))).status, 200);
  await new Promise((r) => setTimeout(r, 900)); assert.equal(f.state().incidents.length, 1);
});

test('prototype review, feedback, a later change and the dashboard key', async (t) => {
  const f = factory(t); await make(f); const c = f.start('run', '--port', '0');
  await until(() => f.state().status === 'waiting_approval', 'prototype review');
  const [, origin, key] = c.text.match(/(http:\/\/127\.0\.0\.1:\d+)\/#(\S+)/); const post = (body, headers = {}) => fetch(`${origin}/api/command`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-factory-key': key, ...headers } });
  assert.equal((await post({ slug: 'demo', type: 'approve' }, { 'x-factory-key': 'wrong' })).status, 401);
  assert.equal((await post({ slug: 'demo', type: 'approve' }, { origin: 'http://evil.test' })).status, 403);
  assert.equal((await fetch(`${origin}/api/doc/demo/..%2f..%2fcalls.jsonl`, { headers: { 'x-factory-key': key } })).status, 404);
  assert.match((await fetch(`${origin}/prototype/demo`)).headers.get('content-security-policy'), /sandbox/);
  assert.equal((await fetch(`${origin}/api/events/demo`)).status, 401); assert.equal((await (await fetch(`${origin}/api/events/demo`, { headers: { 'x-factory-key': key } })).json())[0].type, 'created');
  await post({ slug: 'demo', type: 'feedback', text: 'Make it green' });
  await until(() => f.calls().some((x) => x.role === 'prototyper' && x.prompt.includes('Make it green')) && f.state().status === 'waiting_approval', 'second prototype');
  await post({ slug: 'demo', type: 'approve' }); await until(() => f.state().stage === 'monitor', 'release');
  await f.cli('change', 'demo', 'Add', 'extra'); await until(() => f.state().releases.length === 2 && f.state().stage === 'monitor', 'changed release');
  assert.ok(f.state().stories.some((x) => x.title === 'Extra' && x.status === 'done')); assert.match(f.read('REQUIREMENTS.md'), /Add extra/);
});

test('work resumes after the controller is killed', async (t) => {
  const f = factory(t, '', {}, { FAKE_DELAY: '600' }); await make(f, '--auto'); const c = f.start('run', '--port', '0');
  await until(() => f.state().stories.filter((s) => s.status === 'in_progress').length === 2, 'two running stories');
  c.kill('SIGKILL'); await c.done;
  const r = await f.cli('run', '--once', '--port', '0'); assert.equal(f.state().stage, 'monitor', r.text);
  assert.ok(f.calls().some((x) => x.role === 'fixer' && x.prompt.includes('was interrupted')));
  assert.equal(f.calls().filter((x) => x.role === 'slicer').length, 1);
});

test('the budget stops a product line, and raising it continues', async (t) => {
  const f = factory(t); await make(f, '--auto', '--budget', '0.27'); await f.cli('run', '--once', '--port', '0');
  assert.equal(f.state().status, 'budget'); const spent = f.calls().length; assert.ok(spent <= 4);
  await f.cli('budget', 'demo', '5'); await f.cli('run', '--once', '--port', '0'); assert.equal(f.state().stage, 'monitor', f.state().needs);
});

test('two product lines share one controller', async (t) => {
  const f = factory(t); await make(f, '--auto'); await f.cli('new', 'second', '--text', 'Another', '--auto');
  await f.cli('run', '--once', '--port', '0'); assert.equal(f.state('demo').stage, 'monitor'); assert.equal(f.state('second').stage, 'monitor');
});

test('the house style reaches the prototype, the app and the agents that build screens', async (t) => {
  const f = factory(t); await make(f, '--auto');
  assert.equal((await f.cli('run', '--once', '--port', '0')).code, 0);
  assert.match(f.read('prototype', 'index.html'), /<style id="theme">[\s\S]*--accent[\s\S]*<script id="theme-script">[\s\S]*data-theme-toggle[\s\S]*<h1>Prototype/);
  assert.match(f.read('app', 'design', 'theme.css'), /--accent/);
  for (const [role, seen] of [['slicer', true], ['prototyper', true], ['builder', true], ['security', false]]) assert.equal(f.calls().find((c) => c.role === role).prompt.includes('## House style'), seen, role);
});

test('a product without a house style stays as it is until it is restyled', async (t) => {
  const f = factory(t, '', { theme: '' }); await make(f, '--auto');
  assert.equal((await f.cli('run', '--once', '--port', '0')).code, 0);
  assert.ok(!fs.existsSync(path.join(f.products, 'demo', 'app', 'design'))); assert.ok(f.calls().every((c) => !c.prompt.includes('## House style')));
  const before = f.calls().length; const file = path.join(f.products, 'demo', 'product.json');
  const env = { FACTORY_CONFIG: JSON.stringify({ theme: 'leart', monitor: { intervalSeconds: 0.3, unhealthyAfter: 3 } }) };
  const again = (...a) => { const c = spawn(process.execPath, [bin, ...a], { env: { ...process.env, FACTORY_PRODUCTS: f.products, FACTORY_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), FAKE_DIR: f.dir, ...env } }); return new Promise((r) => c.on('close', r)); };
  assert.equal(await again('restyle', 'demo'), 0); assert.equal(await again('run', '--once', '--port', '0'), 0);
  assert.equal(JSON.parse(fs.readFileSync(file)).theme, 'leart'); assert.match(f.read('app', 'design', 'theme.js'), /data-theme-toggle/);
  assert.ok(f.calls().slice(before).find((c) => c.role === 'builder').prompt.includes('## House style'));
});

test('deleting a product stops its app, keeps its files in the trash and leaves other products alone', async (t) => {
  const f = factory(t); await make(f, '--auto'); await f.cli('new', 'second', '--text', 'Another', '--auto'); const c = f.start('run', '--port', '0');
  await until(() => f.state().stage === 'monitor' && f.state('second').stage === 'monitor', 'both releases'); const { url } = f.state().deploy; const other = f.state('second').deploy.url;
  const [, origin, key] = c.text.match(/(http:\/\/127\.0\.0\.1:\d+)\/#(\S+)/);
  assert.equal((await fetch(`${origin}/api/command`, { method: 'POST', body: JSON.stringify({ slug: 'demo', type: 'delete' }), headers: { 'x-factory-key': key } })).status, 202);
  await until(() => !fs.existsSync(path.join(f.products, 'demo')), 'deletion');
  await assert.rejects(fetch(url)); assert.equal((await fetch(other)).status, 200);
  const [kept] = fs.readdirSync(path.join(f.products, '.trash')); const saved = JSON.parse(fs.readFileSync(path.join(f.products, '.trash', kept, 'product.json')));
  assert.equal(saved.slug, 'demo'); assert.equal(saved.deleting, undefined, 'a restored product is not deleted again');
  await until(() => !fs.readFileSync(path.join(f.products, 'MASTER.md'), 'utf8').includes('demo'), 'the overview');
  assert.equal((await make(f, '--auto')).code, 0, 'the name is free again');
});

test('deleting a product while its agents work stops them', async (t) => {
  const f = factory(t, '', {}, { FAKE_DELAY: '20000' }); await make(f, '--auto'); const c = f.start('run', '--port', '0');
  await until(() => f.calls().length === 1, 'a running agent'); assert.equal((await f.cli('delete', 'demo')).code, 0);
  await until(() => !fs.existsSync(path.join(f.products, 'demo')), 'deletion', 10000);
  await new Promise((r) => setTimeout(r, 700)); assert.equal(fs.existsSync(path.join(f.products, 'demo')), false, 'nothing writes the folder back'); assert.equal(c.exitCode, null);
});
