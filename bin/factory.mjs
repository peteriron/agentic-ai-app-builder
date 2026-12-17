#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { createProduct, sendCommand, snapshot } from '../src/store.mjs';
import { loadConfig } from '../src/util.mjs';

const HELP = `App factory

  factory new <name> --file req.md | --text "..."   Add a product line
      [--budget 15] [--auto] [--compliance "a, b"] [--deploy-command "..." --deploy-url https://...]
  factory run [product ...] [--port 4400] [--once]   Run all product lines, or only these, with the dashboard
  factory dashboard [--port 4400]                    Show the dashboard without running agents
  factory status                                     Print the master overview

  factory approve <product>                          Accept the prototype, the deploy or the open findings
  factory feedback <product> "..."                   Ask for prototype changes
  factory change <product> "..."                     Add requirements to an existing product
  factory restyle <product>                          Give an existing product the house style
  factory retry <product> [story] ["hint"]           Try blocked work again
  factory pause | resume <product>
  factory budget <product> <usd>                     Set a new budget
  factory delete <product>                           Stop a product and move its files to products/.trash/

Commands are queued on disk. A running controller picks them up at once, otherwise the next run does.`;

const { values: o, positionals: [command, ...args] } = parseArgs({ allowPositionals: true, options: {
  file: { type: 'string' }, text: { type: 'string' }, budget: { type: 'string' }, auto: { type: 'boolean' }, compliance: { type: 'string' },
  'deploy-command': { type: 'string' }, 'deploy-url': { type: 'string' }, port: { type: 'string' }, once: { type: 'boolean' }, help: { type: 'boolean' },
} });
const need = (v, what) => { if (!v) throw new Error(`Missing ${what}. Run "factory --help".`); return v; };

async function main() {
  if (o.help || !command) return console.log(HELP);
  const port = Number(o.port ?? loadConfig().dashboardPort);
  switch (command) {
    case 'new': {
      const p = createProduct({ name: need(args[0], 'a name'), requirements: o.file ? fs.readFileSync(o.file, 'utf8') : need(o.text, '--file or --text'), budgetUsd: o.budget, auto: o.auto, compliance: o.compliance?.split(',').map((s) => s.trim()).filter(Boolean), deployCommand: o['deploy-command'], deployUrl: o['deploy-url'] });
      return console.log(`Created products/${p.slug}. Run "factory run" to start.`);
    }
    case 'run': {
      const { Controller } = await import('../src/controller.mjs'); const { startServer } = await import('../src/server.mjs');
      const controller = new Controller({ only: args });
      const web = await startServer({ port, controller });
      console.log(`Dashboard: ${web.url}\nPress Ctrl+C to stop. Work resumes where it left off.`);
      for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => { console.log('\nStopping agents and saving state...'); controller.stop.abort(); });
      try { await controller.run({ once: o.once }); } finally { web.server.close(); web.server.closeAllConnections(); }
      return status();
    }
    case 'dashboard': { const { startServer } = await import('../src/server.mjs'); return console.log(`Dashboard: ${(await startServer({ port })).url}`); }
    case 'status': return status();
    case 'approve': case 'pause': case 'resume': case 'delete': return queue({ type: command });
    case 'restyle': return queue({ type: 'change', restyle: true, text: 'Restyle every screen with the house style. Keep all features, routes, wording and data as they are. Replace the old CSS instead of layering the new style over it, and improve layout and states where the current screens are cramped or bare.' });
    case 'feedback': case 'change': return queue({ type: command, text: need(args.slice(1).join(' '), 'the text') });
    case 'retry': { const story = /^S\d+$/.test(args[1] ?? '') ? args[1] : undefined; return queue({ type: 'retry', story, text: args.slice(story ? 2 : 1).join(' ') || undefined }); }
    case 'budget': return queue({ type: 'budget', value: Number(need(args[1], 'the amount')) });
    default: throw new Error(`Unknown command "${command}". Run "factory --help".`);
  }
}
function queue(c) { sendCommand(need(args[0], 'a product'), c); console.log(`Queued "${c.type}" for ${args[0]}.`); }
function status() {
  const { products, total, byAgent } = snapshot();
  if (!products.length) return console.log('No products yet. Add one with "factory new".');
  console.table(Object.fromEntries(products.map((p) => [p.slug, { stage: p.stage, status: p.status, stories: `${p.stories.filter((s) => s.status === 'done').length}/${p.stories.length}`, spend: `$${p.total.costUsd.toFixed(2)} of $${p.budgetUsd.toFixed(2)}`, tokens: p.total.tokens }])));
  console.table(Object.fromEntries(Object.entries(byAgent).map(([r, t]) => [r, { runs: t.runs, tokens: t.tokens, cost: `$${t.costUsd.toFixed(2)}`, 'largest context': t.peakContext }])));
  console.log(`Total $${total.costUsd.toFixed(2)}, ${total.tokens.toLocaleString('en')} tokens`);
  for (const p of products) if (p.needs) console.log(`\n${p.slug} needs you: ${p.needs}`);
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
