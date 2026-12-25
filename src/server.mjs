// Dashboard server, on this machine only.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Product, createProduct, listSlugs, sendCommand, snapshot } from './store.mjs';
import { KEY_FILE, ROOT, loadConfig, readJsonl, readText } from './util.mjs';

const DOC = /^(REQUIREMENTS|BRIEF|ARCHITECTURE|PROTOTYPE|STATUS|BACKLOG)\.md$|^(stories|handoffs|reports|incidents)\/[\w.-]+\.md$/;
const COMMANDS = new Set(['approve', 'feedback', 'change', 'retry', 'pause', 'resume', 'budget', 'delete']);

/** The dashboard is one file for the browser: the factory floor script goes into the page. */
export const dashboardHtml = () => readText(path.join(ROOT, 'src', 'dashboard.html')).replace('/* floor.js */', () => readText(path.join(ROOT, 'src', 'floor.js')));

async function body(req) {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 500000) throw new Error('Request too large'); }
  return JSON.parse(text || '{}');
}

export function startServer({ port, controller = null }) {
  // Agents may reach localhost, so reading the API or approving anything needs a key that only the terminal shows.
  // It is kept between runs so a bookmark keeps working; the sandboxes cannot read the file.
  let key = readText(KEY_FILE).trim();
  if (!key) { key = randomBytes(18).toString('base64url'); fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true }); fs.writeFileSync(KEY_FILE, key, { mode: 0o600 }); }
  const allowed = (given) => { const a = Buffer.from(String(given ?? '')); const b = Buffer.from(key); return a.length === b.length && timingSafeEqual(a, b); };
  const server = http.createServer(async (req, res) => {
    const send = (code, data, type = 'application/json', headers = {}) => {
      res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...headers });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    try {
      const self = `127.0.0.1:${server.address().port}`; const { host, origin } = req.headers;
      if (host !== self && host !== self.replace('127.0.0.1', 'localhost')) return send(403, { error: 'Unexpected host' });
      if (origin && origin !== `http://${host}`) return send(403, { error: 'Unexpected origin' });
      const url = new URL(req.url, `http://${host}`); const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (req.method === 'GET' && !parts.length) return send(200, dashboardHtml(), 'text/html', { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      if (req.method === 'GET' && parts[0] === 'prototype' && parts.length === 2 && listSlugs().includes(parts[1])) {
        const file = path.join(new Product(parts[1]).dir, 'prototype', 'index.html');
        // Agent-written page: the sandbox policy gives it its own origin and no network.
        return fs.existsSync(file) ? send(200, readText(file), 'text/html', { 'content-security-policy': "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:" }) : send(404, { error: 'No prototype yet' });
      }
      if (parts[0] !== 'api') return send(404, { error: 'Not found' });
      if (!allowed(req.headers['x-factory-key'])) return send(401, { error: 'Open the dashboard with the link shown in the terminal.' });
      if (req.method === 'GET' && parts[1] === 'state') return send(200, { ...snapshot(), agents: controller ? [...controller.runner.active.values()] : [], jobs: controller ? [...controller.runner.jobs.values()] : [], contextLimit: controller?.config.contextLimitTokens ?? loadConfig().contextLimitTokens, maxAgents: controller?.config.maxConcurrentAgents ?? 0, running: Boolean(controller) });
      if (req.method === 'GET' && parts[1] === 'events' && listSlugs().includes(parts[2])) return send(200, readJsonl(new Product(parts[2]).file('events.jsonl')));
      if (req.method === 'GET' && parts[1] === 'doc' && listSlugs().includes(parts[2])) {
        const name = parts.slice(3).join('/');
        if (!DOC.test(name)) return send(404, { error: 'Not found' });
        return send(200, new Product(parts[2]).read(name) || 'Not written yet.', 'text/plain');
      }
      if (req.method === 'POST' && parts[1] === 'products') {
        const b = await body(req);
        // Deploy commands run with your credentials, so they can only be set from the command line.
        return send(201, { slug: createProduct({ name: b.name, requirements: b.requirements, budgetUsd: b.budgetUsd, auto: b.auto === true }).slug });
      }
      if (req.method === 'POST' && parts[1] === 'command') {
        const b = await body(req);
        if (!listSlugs().includes(b.slug) || !COMMANDS.has(b.type)) return send(400, { error: 'Unknown product or command' });
        sendCommand(b.slug, { type: b.type, text: typeof b.text === 'string' ? b.text : undefined, story: typeof b.story === 'string' ? b.story : undefined, value: Number(b.value) || undefined });
        return send(202, { ok: true });
      }
      return send(404, { error: 'Not found' });
    } catch (e) { send(400, { error: e.message }); }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject).listen(port, '127.0.0.1', () => resolve({ server, key, url: `http://127.0.0.1:${server.address().port}/#${key}` }));
  });
}
