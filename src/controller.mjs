// The master controller: runs every product line side by side and shares one pool of agents between them.
import fs from 'node:fs';
import path from 'node:path';
import { Pipeline } from './pipeline.mjs';
import { AbortedError, BudgetError, Runner } from './runner.mjs';
import { Product, listSlugs, writeMaster } from './store.mjs';
import { PRODUCTS, Semaphore, loadConfig, sleep } from './util.mjs';
import { retireApp, stopAll } from './deploy.mjs';

export class Controller {
  lines = new Map(); // slug -> { pipeline, busy }
  stop = new AbortController();
  constructor({ only = [], config = loadConfig() } = {}) {
    this.only = only; this.config = config;
    this.runner = new Runner({ config, semaphore: new Semaphore(config.maxConcurrentAgents), signal: this.stop.signal });
  }

  lock() {
    fs.mkdirSync(PRODUCTS, { recursive: true });
    this.lockFile = path.join(PRODUCTS, '.controller.lock');
    for (let i = 0; i < 2; i++) {
      try { fs.writeFileSync(this.lockFile, String(process.pid), { flag: 'wx' }); return; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const pid = Number(fs.readFileSync(this.lockFile, 'utf8')); let alive = false;
        try { process.kill(pid, 0); alive = pid !== process.pid; } catch (err) { alive = err.code === 'EPERM'; }
        if (alive) throw new Error(`A controller is already running (process ${pid}). Its dashboard also takes new products and commands.`);
        fs.rmSync(this.lockFile, { force: true });
      }
    }
  }

  line(slug) {
    let line = this.lines.get(slug);
    if (!line) this.lines.set(slug, line = { pipeline: new Pipeline(new Product(slug), { config: this.config, runner: this.runner, signal: this.stop.signal }), busy: null });
    return line;
  }

  tick() {
    for (const slug of listSlugs()) {
      if (this.only.length && !this.only.includes(slug)) continue;
      const line = this.line(slug); const { pipeline } = line;
      for (const command of pipeline.product.takeInbox()) pipeline.handle(command);
      if (line.busy) continue;
      if (pipeline.state.deleting) { line.busy = this.remove(pipeline.product).finally(() => { this.lines.delete(slug); }); continue; }
      if (pipeline.signal.aborted) { this.lines.delete(slug); continue; } // paused: start clean on the next tick
      pipeline.takeChange();
      if (pipeline.held) continue;
      line.busy = this.advance(pipeline).finally(() => { line.busy = null; });
    }
  }

  /** Called once the line is quiet, so no agent or app is still writing to the folder. */
  async remove(p) {
    try { await retireApp(p); p.trash(); } catch (e) {
      delete p.state.deleting;
      p.wait('blocked', `The product could not be deleted: ${e.message}`);
    }
  }

  async advance(pipeline) {
    const p = pipeline.product;
    try { await pipeline.step(); } catch (e) {
      if (e instanceof AbortedError || pipeline.signal.aborted) return;
      if (e instanceof BudgetError) return p.wait('budget', `${e.message} Raise it to continue.`);
      p.write('last-error.txt', `${e.stack}\n`);
      p.wait('blocked', `${p.state.stage} stopped: ${String(e.message).slice(0, 400)}`);
    }
  }

  /** With `once`, return when every line is live or needs a person. */
  async run({ once = false } = {}) {
    this.lock();
    try {
      let last = '';
      while (!this.stop.signal.aborted) {
        this.tick();
        const key = [...this.lines.values()].map((l) => l.pipeline.state.updatedAt).join();
        if (key !== last) { writeMaster(); last = key; }
        const lines = [...this.lines.values()];
        if (once && lines.every((l) => !l.pipeline.state.deleting && (l.pipeline.held || l.pipeline.state.stage === 'monitor') && (!l.busy || l.pipeline.state.stage === 'monitor'))) break;
        await sleep(300, this.stop.signal);
      }
    } finally {
      this.stop.abort();
      await Promise.allSettled([...this.lines.values()].map((l) => l.busy));
      await stopAll();
      writeMaster();
      fs.rmSync(this.lockFile, { force: true });
    }
  }
}
