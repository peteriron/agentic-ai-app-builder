import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Semaphore } from './util.mjs';
const exec = promisify(execFile);

// Agents can write inside these repositories, so hooks and repo-configured programs stay off.
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=App Factory', '-c', 'user.email=factory@localhost'];
export async function git(cwd, ...args) {
  const { stdout } = await exec('git', [...SAFE, ...args], { cwd, maxBuffer: 64e6 });
  return stdout.trim();
}

const IGNORE = ['node_modules/', 'dist/', 'build/', '.next/', 'coverage/', '.venv/', '__pycache__/', '.env', '.env.*', '!.env.example', '*.log', 'data/', '.DS_Store', ''].join('\n');

export async function initRepo(dir) {
  if (fs.existsSync(path.join(dir, '.git'))) return;
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), IGNORE);
  // Also outside the tree, so rewriting .gitignore cannot get node_modules or .env committed.
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), IGNORE);
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', 'Start empty app');
}

export const head = (dir, ref = 'HEAD') => git(dir, 'rev-parse', ref);

// Git reads every worktree's files while adding or removing one, and fails on one that is half made. So one at a time.
const worktrees = new Semaphore(1);

/** Reuse a worktree left by an interrupted run, otherwise create one from main. */
export const ensureWorktree = (repo, dir, branch) => worktrees.use(async () => {
  if (fs.existsSync(path.join(dir, '.git'))) return;
  await git(repo, 'worktree', 'prune');
  const exists = await git(repo, 'branch', '--list', branch);
  await git(repo, 'worktree', 'add', '-q', dir, ...(exists ? [branch] : ['-b', branch, 'main']));
});
export const dropWorktree = (repo, dir, branch) => worktrees.use(async () => {
  if (fs.existsSync(dir)) await git(repo, 'worktree', 'remove', '--force', dir);
  if (await git(repo, 'branch', '--list', branch)) await git(repo, 'branch', '-D', branch);
});

export async function commitAll(dir, message) {
  await git(dir, 'add', '-A');
  if (!(await git(dir, 'status', '--porcelain')) && !fs.existsSync(await git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'))) return false;
  await git(dir, 'commit', '-qm', message);
  return true;
}

/** Bring main into the story branch. Returns the conflicted files; empty means merged. */
export async function mergeMain(dir) {
  try { await git(dir, 'merge', '--no-edit', 'main'); return []; } catch (e) {
    const files = await conflicts(dir);
    if (!files.length) throw e;
    return files;
  }
}
export const conflicts = async (dir) => (await git(dir, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);

export async function hasConflictMarkers(dir, files) {
  return files.filter((f) => fs.existsSync(path.join(dir, f)) && /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(dir, f), 'utf8')));
}

const SKIP = [':(exclude)*lock.json', ':(exclude)*.lock', ':(exclude)*.svg', ':(exclude)*.min.*'];
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const diff = (dir, from, ...args) => git(dir, 'diff', ...args, from ?? EMPTY_TREE, 'main', '--', '.', ...SKIP);
