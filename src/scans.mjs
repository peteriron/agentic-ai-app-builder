// Deterministic checks. They cost no tokens, so they run before any reviewer agent.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv, run } from './exec.mjs';
import { CACHE, compactLog, readJson } from './util.mjs';
import { git } from './git.mjs';

// Scanners installed in .cache/bin win over the ones on PATH.
const BIN = path.join(CACHE, 'bin');
const TRIVY_DB = path.join(CACHE, 'trivy');
const scanEnv = () => { const env = cleanEnv({ TRIVY_CACHE_DIR: TRIVY_DB }); return { ...env, PATH: `${BIN}:${env.PATH ?? ''}` }; };
const has = (bin) => { try { execFileSync('/usr/bin/which', [bin], { stdio: 'ignore', env: scanEnv() }); return true; } catch { return false; } };

const SECRET = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/], ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/], ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/], ['Stripe key', /\b[rs]k_live_[A-Za-z0-9]{16,}/], ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['hard-coded credential', /(?:password|passwd|secret|api_?key|token)["']?\s*[:=]\s*["'][^"'\s$<{]{12,}["']/i],
];

async function secrets(app) {
  const files = (await git(app, 'ls-files')).split('\n').filter((f) => f && !/(^|\/)(test|tests|__tests__|fixtures)\/|\.(test|spec)\.|lock/.test(f));
  const hits = [];
  for (const f of files) {
    const full = path.join(app, f); const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1e6) continue;
    fs.readFileSync(full, 'utf8').split('\n').forEach((line, i) => { for (const [name, re] of SECRET) if (re.test(line)) hits.push(`${f}:${i + 1} possible ${name}`); });
  }
  return { name: 'Secret patterns', ok: !hits.length, detail: hits.slice(0, 30).join('\n') || 'none found' };
}

function licences(app, copyleft) {
  const modules = path.join(app, 'node_modules'); const counts = {}; const flagged = [];
  const visit = (dir) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.name.startsWith('@')) { visit(full); continue; }
      const pkg = readJson(path.join(full, 'package.json'), null);
      if (!pkg) continue;
      const licence = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? pkg.licenses?.[0]?.type ?? 'UNKNOWN';
      counts[licence] = (counts[licence] ?? 0) + 1;
      if (licence === 'UNKNOWN' || copyleft.some((c) => new RegExp(`\\b${c}`, 'i').test(licence))) flagged.push(`${pkg.name}@${pkg.version}: ${licence}`);
      visit(path.join(full, 'node_modules'));
    }
  };
  visit(modules);
  return { name: 'Dependency licences', ok: !flagged.length, detail: [Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(', ') || 'no installed npm dependencies', ...flagged.slice(0, 30)].join('\n') };
}

export async function scan(app, config, signal) {
  const opts = { cwd: app, env: scanEnv(), network: true, timeoutMs: 300000, signal };
  const jobs = [secrets(app), Promise.resolve(licences(app, config.copyleftLicenses))];
  const tool = (name, command, writable = [app]) => jobs.push(run(command, { ...opts, writable }).then((r) => ({ name, ok: r.ok, detail: compactLog(r.output, 2500) || 'clean' })));
  const skipped = [];
  if (fs.existsSync(path.join(app, 'package-lock.json'))) tool('npm audit', 'npm audit --audit-level=high');
  const optional = (bin, name, command, when = true, writable) => { if (!when) return; if (has(bin)) tool(name, command, writable); else skipped.push(bin); };
  optional('gitleaks', 'gitleaks', 'gitleaks dir . --no-banner --redact');
  optional('semgrep', 'semgrep', 'semgrep scan --config p/default --error --quiet --metrics=off .');
  optional('trivy', 'trivy', 'trivy fs --quiet --scanners vuln,misconfig --severity HIGH,CRITICAL --exit-code 1 --skip-dirs node_modules .', true, [app, TRIVY_DB]);
  optional('pip-audit', 'pip-audit', 'pip-audit -r requirements.txt', fs.existsSync(path.join(app, 'requirements.txt')));
  const results = await Promise.all(jobs);
  if (skipped.length) results.push({ name: 'Not installed, so skipped', ok: true, detail: skipped.join(', ') });
  return results;
}
