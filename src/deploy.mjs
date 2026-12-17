// Deploy targets and the health monitor. "local" runs the app here; "command" runs the deploy command you configured.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { cleanEnv, killTree, run, spawnCommand } from './exec.mjs';
import { compactLog, readText, sleep } from './util.mjs';

const apps = new Map(); // slug -> { child, port, log, offset, crash, stopping, restarts }
const ERROR_LINE = /\b(uncaught|unhandled|fatal|panic:|traceback|segmentation fault|[A-Z]\w*(Error|Exception):)/i;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const startTime = (pid) => { try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return ''; } };

async function healthy(url, timeoutMs, signal, alive = () => true) {
  const end = Date.now() + timeoutMs; let last = 'no response';
  do {
    if (signal?.aborted) return { ok: false, why: 'stopped' };
    if (!alive()) return { ok: false, why: 'the process exited during start-up' };
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'follow' });
      await r.body?.cancel();
      if (r.ok) return { ok: true };
      last = `HTTP ${r.status}`;
    } catch (e) { last = e.cause?.code ?? e.message; }
    if (Date.now() < end) await sleep(400, signal);
  } while (Date.now() < end);
  return { ok: false, why: last };
}

function launch(p, release, { port, data, log }) {
  const dir = p.file('releases', `r${release.number}`);
  fs.mkdirSync(data, { recursive: true });
  const out = fs.openSync(log, 'a');
  const child = spawnCommand(p.state.contract.commands.start, {
    cwd: dir, writable: [dir, data], network: true, stdio: ['ignore', out, out],
    env: cleanEnv({ PORT: String(port), HOST: '127.0.0.1', DATA_DIR: data, NODE_ENV: 'production' }),
  });
  fs.closeSync(out);
  child.on('error', () => { /* surfaces as a failed health check */ });
  return child;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((r) => child.once('exit', r));
  killTree(child);
  const force = setTimeout(() => killTree(child, 'SIGKILL'), 5000);
  await exited; clearTimeout(force);
}
export async function stopApp(slug) {
  const app = apps.get(slug); if (!app) return;
  app.stopping = true; apps.delete(slug);
  await stopChild(app.child);
}
export const stopAll = () => Promise.all([...apps.keys()].map(stopApp));

function serve(p, release, port) {
  const log = p.file('releases', `r${release.number}.log`);
  const app = { port, log, offset: fs.existsSync(log) ? fs.statSync(log).size : 0, fails: 0, restarts: 0, crash: null, stopping: false, release: release.number };
  const start = () => {
    const child = launch(p, release, { port, data: p.file('data'), log });
    app.child = child;
    p.state.deploy.process = { pid: child.pid, started: child.pid ? startTime(child.pid) : '' }; p.save();
    child.once('exit', (code, signal) => {
      if (app.stopping) return;
      app.crash ??= `The app exited (${signal ?? `code ${code}`})`;
      // Keep users served while the fix is being built.
      if (app.restarts++ < 5) setTimeout(() => { if (!app.stopping) start(); }, 1000 * app.restarts).unref();
    });
  };
  start(); apps.set(p.slug, app);
  return app;
}

/** An app left behind by a controller that was killed. The start time guards against a reused pid. */
function stopOrphan(p) {
  const old = p.state.deploy.process;
  if (!old?.pid || apps.has(p.slug) || !old.started || startTime(old.pid) !== old.started) return;
  try { process.kill(-old.pid, 'SIGTERM'); } catch { /* already gone */ }
}

/** Stop a product's app for good, including one left by an earlier controller. */
export async function retireApp(p) { stopOrphan(p); await stopApp(p.slug); }

async function startLocal(p, release, signal) {
  await retireApp(p);
  const port = p.state.deploy.port ??= await freePort();
  const app = serve(p, release, port);
  p.state.deploy.url = `http://127.0.0.1:${port}/`;
  const health = await healthy(`http://127.0.0.1:${port}${p.state.contract.healthPath}`, 30000, signal, () => !app.crash);
  return { ...health, app };
}

export async function deployRelease(pipeline, release) {
  const p = pipeline.product; const { deploy, contract } = p.state; const signal = pipeline.signal;
  if (deploy.target === 'command') {
    const dir = p.file('releases', `r${release.number}`);
    // Your own command with your own credentials, so it runs outside the sandbox and only after approval.
    const r = await run(deploy.command, { cwd: dir, env: { ...process.env, RELEASE: String(release.number) }, sandbox: false, timeoutMs: 1800000, signal });
    p.write(`releases/r${release.number}.deploy.log`, r.output);
    if (!r.ok) return { ok: false, incident: { title: 'The deploy command failed', detail: compactLog(r.output) } };
    const health = await healthy(new URL(contract.healthPath, deploy.url).href, 120000, signal);
    return health.ok ? { ok: true } : { ok: false, incident: { title: 'The app is unhealthy after deployment', detail: `Health check at ${deploy.url}: ${health.why}. Nothing was rolled back on your platform.` } };
  }
  // Try the release on a spare port with a copy of the data. The live version keeps running meanwhile.
  const data = p.file('data'); const copy = p.file('data-check'); const log = p.file('releases', `r${release.number}.check.log`);
  fs.rmSync(copy, { recursive: true, force: true }); fs.rmSync(log, { force: true });
  if (fs.existsSync(data)) fs.cpSync(data, copy, { recursive: true });
  const port = await freePort();
  const child = launch(p, release, { port, data: copy, log });
  const health = await healthy(`http://127.0.0.1:${port}${contract.healthPath}`, 30000, signal, () => child.exitCode === null && !child.signalCode);
  await stopChild(child); fs.rmSync(copy, { recursive: true, force: true });
  if (!health.ok) return { ok: false, incident: { title: 'The new release does not start', detail: `Health check: ${health.why}\n\n${compactLog(readText(log))}` } };
  const live = await startLocal(p, release, signal);
  if (live.ok) return { ok: true };
  const previous = p.state.releases.findLast((r) => r.status === 'live' && r.number !== release.number);
  if (previous) { await startLocal(p, previous, signal); p.event('rollback', `Rolled back to release ${previous.number}`); } else await stopApp(p.slug);
  return { ok: false, incident: { title: 'The new release failed after the switch', detail: `${live.why}\n\n${compactLog(readText(live.app.log))}` } };
}

function newErrors(app) {
  const size = fs.existsSync(app.log) ? fs.statSync(app.log).size : 0;
  if (size <= app.offset) return '';
  const fd = fs.openSync(app.log, 'r'); const buffer = Buffer.alloc(Math.min(size - app.offset, 1e6));
  fs.readSync(fd, buffer, 0, buffer.length, app.offset); fs.closeSync(fd); app.offset = size;
  const text = buffer.toString('utf8');
  return ERROR_LINE.test(text) ? text : '';
}

const remote = new Map(); // failure counts for apps on your own platform
/** One monitoring round. Returns an incident or null. */
export async function monitor(pipeline) {
  const { product: p, signal } = pipeline; const { intervalSeconds, unhealthyAfter } = pipeline.config.monitor; const { deploy, contract } = p.state;
  if (deploy.target === 'local' && !apps.has(p.slug)) {
    const release = p.state.releases.findLast((r) => r.status === 'live');
    const r = await startLocal(p, release, signal);
    if (signal.aborted) return null;
    p.event('restarted', `Release ${release.number} started again with the controller`); p.save();
    if (!r.ok) return { title: 'The app did not start again', detail: `${r.why}\n\n${compactLog(readText(r.app.log))}` };
  }
  await sleep(intervalSeconds * 1000, signal);
  if (signal.aborted) return null;
  const app = apps.get(p.slug);
  if (app) {
    const errors = newErrors(app);
    if (app.crash) { const title = app.crash; app.crash = null; return { title, detail: compactLog(errors || readText(app.log)) }; }
    if (errors) return { title: 'The app logged an error', detail: compactLog(errors) };
  }
  const health = await healthy(new URL(contract.healthPath, deploy.url).href, 0, signal);
  if (signal.aborted) return null;
  const fails = health.ok ? 0 : (remote.get(p.slug) ?? 0) + 1;
  remote.set(p.slug, fails); deploy.health = { ok: health.ok, at: new Date().toISOString(), why: health.why ?? null }; p.save();
  if (fails < unhealthyAfter) return null;
  remote.set(p.slug, 0);
  return { title: `The health check failed ${fails} times in a row`, detail: `${health.why}\n\n${app ? compactLog(readText(app.log).slice(-20000)) : ''}` };
}
