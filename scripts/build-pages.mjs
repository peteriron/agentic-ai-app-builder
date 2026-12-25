// Writes docs/: the dashboard as a read-only recording of one product, for GitHub Pages.
// Everything embedded here becomes public, so fields are picked by name.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dashboardHtml } from '../src/server.mjs';
import { Product, snapshot } from '../src/store.mjs';
import { KEY_FILE, ROOT, loadConfig, readJsonl, readText, writeFile } from '../src/util.mjs';

const slug = process.argv[2];
if (!slug) throw new Error('Usage: npm run build-pages -- <product>');
const repo = 'https://github.com/peteriron/agentic-ai-app-builder';
const product = new Product(slug);
const found = snapshot().products.find((p) => p.slug === slug);
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const p = {
  ...pick(found, ['slug', 'name', 'stage', 'status', 'needs', 'budgetUsd', 'epics', 'total', 'byAgent', 'hasPrototype']),
  stories: found.stories.map((s) => pick(s, ['id', 'epic', 'title', 'status', 'attempts'])),
  events: found.events.map((e) => pick(e, ['ts', 'type', 'message'])), deploy: { health: found.deploy.health },
  runs: found.runs.map((r) => pick(r, ['ts', 'role', 'story', 'status', 'peakContext', 'costUsd', 'turns', 'ms'])),
};
const docs = {};
for (const f of ['REQUIREMENTS.md', 'BRIEF.md', 'ARCHITECTURE.md', 'PROTOTYPE.md', 'BACKLOG.md', 'STATUS.md', ...found.stories.map((s) => `stories/${s.id}.md`)]) docs[`${slug}/${f}`] = product.read(f) || 'Not written yet.';
// The whole run, so visitors can replay it on the factory floor.
const timeline = readJsonl(product.file('events.jsonl')).map((e) => pick(e, ['ts', 'type', 'message', 'runId', 'sent', 'promptChars', 'returned']));
const demo = { repo, docs, timelines: { [slug]: timeline }, state: { generatedAt: null, products: [p], total: p.total, byAgent: p.byAgent, agents: [], jobs: [], contextLimit: loadConfig().contextLimitTokens, maxAgents: 0, running: false } };

const json = JSON.stringify(demo).replaceAll('<', '\\u003c');
const html = dashboardHtml().replace("<script>\n'use strict'", () => `<script>window.FACTORY_DEMO = ${json};</script>\n<script>\n'use strict'`);
const prototype = product.read('prototype', 'index.html');
const key = readText(KEY_FILE).trim();
for (const text of [html, prototype]) for (const secret of [os.homedir(), key].filter(Boolean)) if (text.includes(secret)) throw new Error('The page contains a local path or the dashboard key. Nothing was written.');
fs.rmSync(path.join(ROOT, 'docs'), { recursive: true, force: true });
writeFile(path.join(ROOT, 'docs', 'index.html'), html);
writeFile(path.join(ROOT, 'docs', '.nojekyll'), '');
if (prototype) writeFile(path.join(ROOT, 'docs', 'prototype', slug, 'index.html'), prototype);
console.log('Wrote docs/');
