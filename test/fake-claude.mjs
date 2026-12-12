#!/usr/bin/env node
// Stands in for the claude CLI: same flags and stream format, scripted behaviour per role. Costs nothing.
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2); const arg = (n) => args[args.indexOf(n) + 1];
let prompt = ''; for await (const c of process.stdin) prompt += c;
const system = arg('--system-prompt'); const schema = JSON.parse(arg('--json-schema'));
const ROLE = [['slicer', 'You are the product slicer'], ['prototyper', 'You are the prototyper'], ['builder', 'You are a story builder'], ['fixer', 'You are the fixer'], ['quality', 'You are the quality reviewer'], ['security', 'You are the security reviewer'], ['compliance', 'You are the compliance reviewer'], ['releaser', 'You are the release engineer'], ['diagnoser', 'You are the production diagnoser']].find(([, t]) => system.includes(t))[0];
const scenario = new Set((process.env.FAKE_SCENARIO ?? '').split(','));
const dir = process.env.FAKE_DIR; const once = (name) => { const f = path.join(dir, name); if (!scenario.has(name) || fs.existsSync(f)) return false; fs.writeFileSync(f, ''); return true; };
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ role: ROLE, model: arg('--model'), prompt, cwd: process.cwd(), at: Date.now() }) + '\n');
const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n');
const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000 };
emit({ type: 'system', subtype: 'init' });
emit({ type: 'assistant', message: { id: 'm1', usage, content: [{ type: 'tool_use', name: 'Write', input: { file_path: path.join(process.cwd(), 'x.js') } }] } });
await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY ?? 30)));

const id = prompt.match(/^# (S\d+) (.*)$/m); const w = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const server = (crash) => `const http = require('node:http');
const s = http.createServer((q, r) => { ${crash ? "if (q.url === '/boom') { setTimeout(() => { throw new Error('kaboom'); }, 5); }" : ''} r.end('ok'); });
if (require.main === module) { s.listen(process.env.PORT, '127.0.0.1'); process.on('SIGTERM', () => process.exit(0)); }
module.exports = s;\n`;
const testFile = (n) => `const t = require('node:test'); const a = require('node:assert'); t('${n}', () => a.ok(require('../src/${n}.js')));\n`;
function build() {
  if (id[2] === 'Skeleton') {
    w('package.json', JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test test/*.test.js', start: 'node src/server.js' } }));
    w('src/server.js', server(scenario.has('crash'))); w('src/shared.js', 'module.exports = [];\n'); w('test/server.test.js', testFile('server'));
  } else if (ROLE === 'releaser') w('README.md', '# Demo\n');
  else {
    w(`src/${id[1]}.js`, once('bad-test') ? 'module.exports = null;\n' : 'module.exports = 1;\n'); w(`test/${id[1]}.test.js`, testFile(id[1]));
    if (scenario.has('conflict') && !id[2].startsWith('Fix')) w('src/shared.js', `module.exports = ['${id[1]}'];\n`);
    if (id[2].includes('crash')) w('src/server.js', server(false));
  }
  return { status: 'done', summary: 'Built', handoff: `HANDOFF-${id[1]}` };
}
const story = (sid, title, blockedBy, touches) => ({ id: sid, title, what: `${title} behaviour`, acceptance: ['It works'], blockedBy, touches });
const out = {
  slicer: () => prompt.includes('## Change request')
    ? { brief: 'Brief two', architecture: 'Arch two', commands: { install: '', test: 'npm test', lint: '', build: '', start: 'node src/server.js' }, healthPath: '/', epics: [{ title: 'Change', stories: [story('S1', 'Extra', [], ['src/extra'])] }] }
    : { brief: 'Brief', architecture: 'Arch', commands: { install: '', test: 'npm test', lint: '', build: '', start: 'node src/server.js' }, healthPath: '/', epics: [{ title: 'Core', stories: [story('S1', 'Skeleton', [], ['src']), story('S2', 'Alpha', ['S1'], ['src/alpha']), story('S3', 'Beta', ['S1'], ['src/beta'])] }] },
  prototyper: () => { w('index.html', '<h1>Prototype</h1>'); return { summary: 'Made it', decisions: 'Use blue', questions: [] }; },
  builder: build, releaser: build,
  fixer: () => {
    if (prompt.includes('conflicts in')) { w('src/shared.js', "module.exports = ['S2', 'S3'];\n"); return { status: 'done', summary: 'Resolved', handoff: 'merged' }; }
    return build();
  },
  quality: () => ({ verdict: 'Fine', findings: once('finding') ? [{ severity: 'high', title: 'Broken flow', file: 'src/server.js:1', detail: 'd', fix: 'f' }, { severity: 'low', title: 'Nit', file: 'src/server.js', detail: 'd', fix: 'f' }] : [] }),
  security: () => ({ verdict: 'Fine', findings: [] }), compliance: () => ({ verdict: 'Fine', findings: [] }),
  diagnoser: () => ({ rootCause: 'boom route throws', confidence: 'high', story: { title: 'Fix crash on boom', what: 'Remove the throw', acceptance: ['No crash'], touches: ['src/server.js'] } }),
}[ROLE]();
for (const k of schema.required) if (!(k in out)) throw new Error(`fake ${ROLE} misses ${k}`);
emit({ type: 'result', subtype: 'success', is_error: false, structured_output: out, total_cost_usd: 0.01, modelUsage: { m: { inputTokens: 10, outputTokens: 100, cacheReadInputTokens: 5000, cacheCreationInputTokens: 1000 } } });
