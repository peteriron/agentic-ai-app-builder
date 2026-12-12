import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// FACTORY_PRODUCTS lets the tests use a throwaway folder.
export const PRODUCTS = process.env.FACTORY_PRODUCTS || path.join(ROOT, 'products');
export const CACHE = path.join(ROOT, '.cache');
export const KEY_FILE = path.join(CACHE, 'dashboard.key');

export function loadConfig() {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'factory.config.json'), 'utf8'));
  return process.env.FACTORY_CONFIG ? { ...config, ...JSON.parse(process.env.FACTORY_CONFIG) } : config;
}

export const now = () => new Date().toISOString();
export const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export function readText(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

/** Write via rename so a crash never leaves a half-written state file. */
export function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');
export const readJson = (file, fallback) => { const t = readText(file); return t ? JSON.parse(t) : fallback; };

export function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + '\n');
}

export function readJsonl(file) {
  const rows = [];
  for (const line of readText(file).split('\n')) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn final line after a crash */ }
  }
  return rows;
}

/** Counting semaphore, first come first served. */
export class Semaphore {
  #free; #queue = [];
  constructor(size) { this.#free = size; }
  async use(fn) {
    if (this.#free > 0) this.#free--;
    else await new Promise((resolve) => this.#queue.push(resolve));
    try { return await fn(); } finally {
      const next = this.#queue.shift();
      if (next) next(); else this.#free++;
    }
  }
}

const NOISE = /^\s*(npm (notice|warn|timing)|$|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/i;
const SIGNAL = /(error|fail|not ok|assert|expected|actual|exception|traceback|✖|✗|×|conflict)/i;

/**
 * Shrink command output to what an agent needs: signal lines with a little context, plus the tail.
 * Long build logs are the biggest avoidable source of context growth.
 */
export function compactLog(text, maxChars = 5000) {
  // eslint-disable-next-line no-control-regex
  const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).filter((l) => !NOISE.test(l)).map((l) => l.slice(0, 300));
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;
  const keep = new Set();
  let size = 0;
  const add = (i) => {
    if (i < 0 || i >= lines.length || keep.has(i) || size + lines[i].length > maxChars) return;
    keep.add(i); size += lines[i].length + 1;
  };
  for (let i = lines.length - 1; i >= lines.length - 25; i--) add(i);
  lines.forEach((l, i) => { if (SIGNAL.test(l)) for (let j = i - 1; j <= i + 3; j++) add(j); });
  let out = ''; let previous = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== previous + 1) out += `[${i - previous - 1} lines omitted]\n`;
    out += lines[i] + '\n'; previous = i;
  }
  return out;
}

/** Join titled sections into one prompt, trimming the longest optional ones if it goes over the cap. */
export function packContext(sections, maxChars) {
  const items = sections.filter((s) => s.body?.trim()).map((s) => ({ ...s, body: s.body.trim() }));
  const total = () => items.reduce((n, s) => n + s.body.length + s.title.length + 6, 0);
  while (total() > maxChars) {
    const longest = items.filter((s) => !s.required && s.body.length > 400).sort((a, b) => b.body.length - a.body.length)[0];
    if (!longest) break;
    const target = Math.max(300, longest.body.length - (total() - maxChars) - 40);
    longest.body = longest.body.slice(0, target) + '\n[trimmed to fit the context budget]';
  }
  return items.map((s) => `## ${s.title}\n${s.body}`).join('\n\n');
}

export const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
