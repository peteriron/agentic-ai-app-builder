// Vendors third-party skills at pinned commits. They run inside agents, so review the diff after changing a pin.
// Usage: npm run sync-skills            check files against the lock and restore missing skills
//        npm run sync-skills -- --update  move every pin to the latest commit
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, readJson, writeJson } from '../src/util.mjs';

const lockFile = path.join(ROOT, 'skills', 'skills.lock.json');
const lock = readJson(lockFile);
const update = process.argv.includes('--update');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : [])).sort();
export const hash = (dir) => walk(dir).reduce((h, f) => h.update(path.relative(dir, f)).update('\0').update(fs.readFileSync(f)).update('\0'), createHash('sha256')).digest('hex');

const clones = {};
function clone(repo, commit) {
  const key = `${repo}@${commit}`;
  if (clones[key]) return clones[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  git(dir, 'init', '-q');
  git(dir, 'fetch', '-q', '--depth', '1', `https://github.com/${repo}`, commit);
  git(dir, 'checkout', '-q', 'FETCH_HEAD');
  return (clones[key] = dir);
}

for (const [name, skill] of Object.entries(lock.skills)) {
  const target = path.join(ROOT, 'skills', name);
  if (!update && fs.existsSync(target)) {
    const ok = hash(target) === skill.sha256;
    console.log(`${ok ? 'ok      ' : 'CHANGED '} ${name}`);
    if (!ok) process.exitCode = 1;
    continue;
  }
  const source = clone(skill.repo, update || !skill.commit ? 'HEAD' : skill.commit);
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(source, skill.path), target, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() });
  if (!fs.existsSync(path.join(target, 'LICENSE')) && !fs.existsSync(path.join(target, 'LICENSE.txt'))) fs.copyFileSync(path.join(source, 'LICENSE'), path.join(target, 'LICENSE'));
  const found = hash(target);
  if (!update && skill.sha256 && found !== skill.sha256) throw new Error(`${name}: downloaded files do not match the lock`);
  Object.assign(skill, { commit: git(source, 'rev-parse', 'HEAD'), sha256: found });
  console.log(`fetched  ${name}  ${skill.repo}@${skill.commit.slice(0, 7)}`);
}
for (const dir of Object.values(clones)) fs.rmSync(dir, { recursive: true, force: true });
writeJson(lockFile, lock);
