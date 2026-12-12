// Runs commands that execute agent-written code (install, test, build, start) inside a sandbox.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CACHE, KEY_FILE } from './util.mjs';

const HOME = os.homedir();
const SECRET_PATHS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config', '.claude', '.claude.json', '.npmrc', '.netrc', '.git-credentials', 'Library/Keychains', 'Documents', 'Desktop', 'Downloads'];
const q = (p) => JSON.stringify(p);

/** Only these variables reach agent-written code. Tokens in your shell do not. */
export function cleanEnv(extra = {}) {
  const env = { CI: '1', NO_COLOR: '1', npm_config_cache: path.join(CACHE, 'npm'), npm_config_update_notifier: 'false', npm_config_fund: 'false' };
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'SHELL']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, ...extra };
}

function seatbelt({ writable, network }) {
  const real = (p) => { fs.mkdirSync(p, { recursive: true }); return fs.realpathSync(p); };
  const allowed = [...writable, path.join(CACHE, 'npm'), os.tmpdir()].map(real);
  return [
    '(version 1)', '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${allowed.map((p) => `(subpath ${q(p)})`).join(' ')} (subpath "/dev"))`,
    `(deny file-read* ${SECRET_PATHS.map((p) => `(subpath ${q(path.join(HOME, p))})`).join(' ')})`,
    `(allow file-read* ${allowed.map((p) => `(subpath ${q(p)})`).join(' ')})`,
    `(deny file-read* (literal ${q(KEY_FILE)}))`,
    network ? '' : '(deny network-outbound) (allow network-outbound (remote ip "localhost:*") (remote unix-socket))',
  ].join('\n');
}

/** Spawn a shell command in the sandbox. `sandbox: false` is only for commands the user wrote. */
export function spawnCommand(command, { cwd, env, writable = [cwd], network = false, sandbox = true, stdio = ['ignore', 'pipe', 'pipe'] }) {
  let file = '/bin/sh'; let args = ['-c', command];
  if (sandbox) {
    if (process.platform === 'darwin') { args = ['-p', seatbelt({ writable, network }), file, ...args]; file = '/usr/bin/sandbox-exec'; }
    else if (process.env.FACTORY_ALLOW_UNSANDBOXED !== '1') {
      throw new Error('Agent-written code is only sandboxed on macOS. Run the factory in a container and set FACTORY_ALLOW_UNSANDBOXED=1 to continue here.');
    }
  }
  return spawn(file, args, { cwd, env: env ?? cleanEnv(), stdio, detached: true });
}

/** Kill the whole process group, since test runners and dev servers leave children behind. */
export function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

export function run(command, options) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawnCommand(command, options);
    let output = ''; let timedOut = false;
    const collect = (chunk) => { output += chunk; if (output.length > 2e6) output = output.slice(-1e6); };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const abort = () => killTree(child, 'SIGKILL');
    const timer = setTimeout(() => { timedOut = true; abort(); }, options.timeoutMs ?? 600000);
    options.signal?.addEventListener('abort', abort, { once: true });
    const finish = (code) => {
      clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
      if (timedOut) output += `\nerror: command timed out after ${Math.round((Date.now() - started) / 1000)}s`;
      resolve({ ok: code === 0 && !timedOut, code, output, ms: Date.now() - started });
    };
    child.on('error', (e) => { output += e.message; finish(-1); });
    child.on('close', finish);
  });
}
