// Product state on disk. product.json has one writer, the controller; everyone else drops a file in inbox/.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PRODUCTS, appendJsonl, loadConfig, now, readJson, readJsonl, readText, slugify, writeFile, writeJson } from './util.mjs';

export const STAGES = ['slice', 'prototype', 'build', 'verify', 'package', 'deploy', 'monitor'];

export class Product {
  constructor(slug) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`Invalid product name: ${slug}`);
    this.slug = slug;
    this.dir = path.join(PRODUCTS, slug);
    this.state = readJson(this.file('product.json'));
    if (!this.state) throw new Error(`No product called "${slug}". Run "factory status" to list them.`);
  }
  file(...parts) { return path.join(this.dir, ...parts); }
  read(...parts) { return readText(this.file(...parts)); }
  write(name, content) { writeFile(this.file(name), content); }
  get app() { return this.file('app'); }

  save() {
    this.state.updatedAt = now();
    writeJson(this.file('product.json'), this.state);
    writeFile(this.file('STATUS.md'), statusMarkdown(this));
  }
  event(type, message, extra = {}) { appendJsonl(this.file('events.jsonl'), { ts: now(), type, message, ...extra }); }
  ledger() { return readJsonl(this.file('ledger.jsonl')); }
  spent() { return this.ledger().reduce((n, r) => n + (r.costUsd || 0), 0); }

  setStage(stage) {
    Object.assign(this.state, { stage, status: 'running', needs: null });
    this.event('stage', `Entered ${stage}`);
    this.save();
  }
  /** Stop and ask for a person. */
  wait(status, message) {
    Object.assign(this.state, { status, needs: message });
    this.event(status, message);
    this.save();
  }
  /** Move the whole product out of the way. It can be put back by moving the folder back. */
  trash() {
    const target = path.join(PRODUCTS, '.trash', `${this.slug}-${now().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(this.dir, target);
    this.dir = target;
    delete this.state.deleting;
    this.event('deleted', 'Product deleted'); this.save();
  }
  story(id) { return this.state.stories.find((s) => s.id === id); }

  takeInbox() {
    const dir = this.file('inbox');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
      const file = path.join(dir, f); const command = readJson(file, null);
      fs.rmSync(file); return command;
    }).filter(Boolean);
  }
}

export const listSlugs = () => (fs.existsSync(PRODUCTS) ? fs.readdirSync(PRODUCTS) : []).filter((s) => fs.existsSync(path.join(PRODUCTS, s, 'product.json'))).sort();

export function createProduct({ name, requirements, budgetUsd, auto = false, compliance, deployCommand, deployUrl }) {
  const slug = slugify(name ?? '');
  if (!slug) throw new Error('Give the product a name with at least one letter or number.');
  if (!requirements?.trim()) throw new Error('Requirements are empty.');
  if (deployCommand && !/^https?:\/\//.test(deployUrl ?? '')) throw new Error('A deploy command also needs --deploy-url, so the app can be health-checked.');
  const dir = path.join(PRODUCTS, slug);
  if (fs.existsSync(dir)) throw new Error(`Product "${slug}" already exists.`);
  writeFile(path.join(dir, 'REQUIREMENTS.md'), requirements.trim() + '\n');
  writeJson(path.join(dir, 'product.json'), {
    slug, name: name.trim(), createdAt: now(), stage: 'slice', status: 'running', needs: null,
    budgetUsd: Number(budgetUsd) > 0 ? Number(budgetUsd) : loadConfig().defaultBudgetUsd,
    // --auto skips the prototype review. Deploys through your own command always wait for approval.
    approvals: { prototype: !auto, deploy: Boolean(deployCommand) },
    compliance: compliance?.length ? compliance : ['GDPR data handling', 'WCAG 2.2 AA accessibility', 'open source licences'],
    deploy: deployCommand ? { target: 'command', command: deployCommand, url: deployUrl } : { target: 'local' },
    theme: loadConfig().theme || null,
    contract: null, epics: [], stories: [], verify: { cycle: 0, lastSha: null }, releases: [], incidents: [],
  });
  const product = new Product(slug);
  product.event('created', 'Product line created');
  product.save();
  return product;
}

export function sendCommand(slug, command) {
  new Product(slug); // validates
  writeJson(path.join(PRODUCTS, slug, 'inbox', `${Date.now()}-${randomUUID().slice(0, 8)}.json`), { ts: now(), ...command });
}

const money = (n) => `$${n.toFixed(2)}`;

export function summarise(rows) {
  const total = { runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, costUsd: 0, peakContext: 0, ms: 0 };
  for (const r of rows) {
    total.runs++;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'costUsd', 'ms']) total[k] += r[k] || 0;
    total.peakContext = Math.max(total.peakContext, r.peakContext || 0);
  }
  total.tokens = total.input + total.output + total.cacheRead + total.cacheWrite;
  return total;
}
export const groupBy = (rows, key) => Object.fromEntries(Object.entries(Object.groupBy(rows, (r) => r[key])).map(([k, v]) => [k, summarise(v)]));

function statusMarkdown(p) {
  const s = p.state; const rows = p.ledger(); const total = summarise(rows);
  const mark = { done: 'x', in_progress: '~', blocked: '!', todo: ' ' };
  return [
    `# ${s.name}`, '', `Stage: **${s.stage}** (${s.status})`, s.needs ? `\nNeeds you: ${s.needs}` : '',
    `\nSpend: ${money(total.costUsd)} of ${money(s.budgetUsd)}, ${total.tokens.toLocaleString('en')} tokens, ${total.runs} agent runs, largest context ${total.peakContext.toLocaleString('en')} tokens`,
    ...s.epics.flatMap((e) => ['', `## ${e.id} ${e.title}`, ...s.stories.filter((x) => x.epic === e.id).map((x) => `- [${mark[x.status] ?? ' '}] ${x.id} ${x.title}`)]),
    '', '## Spend by agent', '', '| Agent | Runs | Tokens | Cost |', '|---|---|---|---|',
    ...Object.entries(groupBy(rows, 'role')).map(([r, t]) => `| ${r} | ${t.runs} | ${t.tokens.toLocaleString('en')} | ${money(t.costUsd)} |`), '',
  ].join('\n');
}

/** Everything the dashboard and `factory status` need. */
export function snapshot() {
  const products = []; const all = [];
  for (const slug of listSlugs()) {
    const p = new Product(slug); const rows = p.ledger();
    all.push(...rows.map((r) => ({ ...r, product: slug })));
    products.push({ ...p.state, total: summarise(rows), byAgent: groupBy(rows, 'role'), events: readJsonl(p.file('events.jsonl')).slice(-30).reverse(), runs: rows.slice(-40).reverse(), hasPrototype: fs.existsSync(p.file('prototype', 'index.html')) });
  }
  return { generatedAt: now(), products, total: summarise(all), byAgent: groupBy(all, 'role') };
}

export function writeMaster() {
  const { products, total, byAgent } = snapshot();
  writeFile(path.join(PRODUCTS, 'MASTER.md'), [
    '# Product lines', '', `Updated ${now()}. Total ${money(total.costUsd)}, ${total.tokens.toLocaleString('en')} tokens.`, '',
    '| Product | Stage | Status | Stories | Spend | Tokens | Needs you |', '|---|---|---|---|---|---|---|',
    ...products.map((p) => `| [${p.name.replaceAll('|', '/')}](${p.slug}/STATUS.md) | ${p.stage} | ${p.status} | ${p.stories.filter((s) => s.status === 'done').length}/${p.stories.length} | ${money(p.total.costUsd)} of ${money(p.budgetUsd)} | ${p.total.tokens.toLocaleString('en')} | ${(p.needs ?? '').replaceAll('|', '/').replaceAll('\n', ' ')} |`),
    '', '| Agent | Runs | Tokens | Cost | Largest context |', '|---|---|---|---|---|',
    ...Object.entries(byAgent).map(([r, t]) => `| ${r} | ${t.runs} | ${t.tokens.toLocaleString('en')} | ${money(t.costUsd)} | ${t.peakContext.toLocaleString('en')} |`), '',
  ].join('\n'));
}
