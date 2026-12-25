// Starts one short-lived headless Claude agent per task and records what it used.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CACHE, KEY_FILE, ROOT, appendJsonl, now, readText, sleep } from './util.mjs';
import { killTree } from './exec.mjs';
import { SCHEMAS } from './schemas.mjs';

const SKILLS = path.join(ROOT, 'skills');
// USD per million tokens, used only when an agent is stopped before it reports its own cost.
const PRICES = { opus: [4, 20, 0.2, 8], sonnet: [2, 10, 0.1, 4], haiku: [0.1, 0.5, 0.01, 0.2] };

const MIN_RUN_USD = 0.25;

export class BudgetError extends Error {}
export class AbortedError extends Error {}

/** agents/<role>.md: frontmatter holds the settings, the body is the system prompt. */
export function loadRole(role) {
  const text = readText(path.join(ROOT, 'agents', `${role}.md`));
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new Error(`agents/${role}.md is missing or has no frontmatter`);
  const meta = Object.fromEntries(match[1].split('\n').map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]));
  const list = (v) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);
  return { role, model: meta.model, effort: meta.effort, maxUsd: Number(meta.maxUsd), tools: list(meta.tools), skills: list(meta.skills), prompt: match[2].trim() };
}

function systemPrompt(role) {
  const skills = role.skills.map((name) => {
    const body = readText(path.join(SKILLS, name, 'SKILL.md'));
    if (!body) throw new Error(`Skill "${name}" is missing. Run: npm run sync-skills`);
    return `<skill name="${name}" dir="${path.join(SKILLS, name)}">\n${body.replace(/^---\n[\s\S]*?\n---\n/, '').trim()}\n</skill>`;
  });
  // Stable text only: identical bytes for every run of a role, so it is served from the prompt cache.
  return [role.prompt, readText(path.join(ROOT, 'agents', '_shared.md')).trim(), ...skills].join('\n\n');
}

function settings(config) {
  return JSON.stringify({
    permissions: { blockReadsOutsideWorkingDirectories: true },
    sandbox: {
      enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      filesystem: { allowWrite: [path.join(CACHE, 'npm')], denyRead: [KEY_FILE] },
      network: { allowLocalBinding: true, strictAllowlist: true, allowedDomains: config.sandbox.allowedDomains },
    },
  });
}

const contextOf = (u) => (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
const isRateLimit = (r) => r && r.is_error && (r.api_error_status === 429 || r.api_error_status === 529 || /usage limit|rate limit|hit your .*limit|overloaded/i.test(String(r.result ?? '')));

/** One line about what an agent handed back. */
const returned = (o) => (o ? String(o.summary ?? o.verdict ?? o.rootCause ?? (o.epics ? `A brief, an architecture and stories: ${o.epics.flatMap((e) => e.stories).length}` : '')).slice(0, 300) : '');

export class Runner {
  active = new Map();
  jobs = new Map(); // what the orchestrator itself is doing, for the dashboard
  constructor({ config, semaphore, signal }) {
    Object.assign(this, { config, semaphore, signal });
    this.bin = process.env.FACTORY_CLAUDE_BIN || 'claude';
  }

  spentInFlight(slug) { return [...this.active.values()].filter((a) => a.product === slug).reduce((n, a) => n + a.maxUsd, 0); }

  /** Run a role to completion and return its structured output. */
  async run(product, roleName, { prompt, sent = [], cwd, story = null, model, signal }) {
    const role = loadRole(roleName);
    if (model) role.model = model;
    for (let limited = 0; ;) {
      const result = await this.semaphore.use(async () => {
        if (signal?.aborted || this.signal?.aborted) throw new AbortedError('Stopped');
        const unspent = product.state.budgetUsd - product.spent();
        if (unspent < MIN_RUN_USD) throw new BudgetError(`The $${product.state.budgetUsd.toFixed(2)} budget is used up.`);
        // Parallel runs reserve their cap, so together they cannot pass the product budget.
        const left = unspent - this.spentInFlight(product.slug);
        if (left < MIN_RUN_USD) return { status: 'reserved' };
        return this.#once(product, role, { prompt, sent, cwd, story, signal, maxUsd: Math.min(role.maxUsd, left) });
      });
      if (result.status === 'reserved') await sleep(1000, signal ?? this.signal);
      else if (result.status === 'rate_limited') {
        const wait = Math.min(60000 * 3 ** limited++, 1800000);
        product.event('rate_limited', `${roleName} hit a usage limit; retrying in ${Math.round(wait / 60000)} min`);
        await sleep(wait, signal ?? this.signal);
      } else return result;
    }
  }

  async #once(product, role, { prompt, sent, cwd, story, signal, maxUsd }) {
    const id = `${role.role}-${randomUUID().slice(0, 8)}`;
    const transcript = product.file('runs', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--model', role.model, '--effort', role.effort,
      '--system-prompt', systemPrompt(role), '--tools', role.tools.join(','),
      // Bash needs no approval because it cannot leave the sandbox (allowUnsandboxedCommands is off).
      '--allowedTools', [`Read(/${SKILLS}/**)`, ...(role.tools.includes('Bash') ? ['Bash'] : [])].join(','), '--json-schema', JSON.stringify(SCHEMAS[role.role]),
      '--max-budget-usd', maxUsd.toFixed(2), '--settings', settings(this.config),
      // Load nothing from the user's or the generated app's Claude setup: smaller context, no planted hooks.
      '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    ];
    const info = { id, product: product.slug, role: role.role, model: role.model, story, startedAt: now(), maxUsd, context: 0, turns: 0, activity: 'starting', sent, promptChars: prompt.length, steps: [] };
    this.active.set(id, info);
    // floor.js reads role, story and result back from these two messages, so keep their form.
    product.event('agent', `${role.role} started${story ? ` on ${story}` : ''}`, { runId: id, sent, promptChars: prompt.length });

    const env = { ...process.env, npm_config_cache: path.join(CACHE, 'npm'), BASH_MAX_OUTPUT_LENGTH: '8000', BASH_DEFAULT_TIMEOUT_MS: '180000', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
    fs.mkdirSync(env.npm_config_cache, { recursive: true });
    const child = spawn(this.bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const started = Date.now(); const usage = new Map(); const log = fs.createWriteStream(transcript);
    let final = null; let stopped = null; let stderr = ''; let peakContext = 0;
    const stop = (why) => { stopped ??= why; killTree(child); setTimeout(() => killTree(child, 'SIGKILL'), 5000).unref(); };
    const onAbort = () => stop('aborted');
    const signals = [signal, this.signal].filter(Boolean);
    signals.forEach((s) => s.addEventListener('abort', onAbort, { once: true }));
    const timer = setTimeout(() => stop('timeout'), this.config.agentTimeoutMinutes * 60000);

    const onEvent = (e) => {
      if (e.type === 'result') { final = e; return; }
      if (e.type !== 'assistant' || !e.message) return;
      const u = e.message.usage;
      if (u) {
        if (!usage.has(e.message.id)) info.turns++;
        usage.set(e.message.id, u);
        info.context = contextOf(u); peakContext = Math.max(peakContext, info.context);
        if (info.context > this.config.contextLimitTokens) stop('context_limit');
      }
      const tool = e.message.content?.find?.((c) => c.type === 'tool_use');
      if (tool) {
        const target = tool.input?.file_path ? path.relative(cwd, tool.input.file_path) : tool.input?.description ?? tool.input?.pattern ?? '';
        info.activity = `${tool.name === 'StructuredOutput' ? 'reporting result' : tool.name} ${target}`.trim().slice(0, 120);
        if (info.steps.at(-1)?.text !== info.activity) info.steps = [...info.steps.slice(-19), { at: now(), text: info.activity }];
      }
    };

    const code = await new Promise((resolve) => {
      let buffer = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        log.write(chunk); buffer += chunk;
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) { if (!line.trim()) continue; let e; try { e = JSON.parse(line); } catch { continue; } onEvent(e); }
      });
      child.stderr.setEncoding('utf8').on('data', (c) => { stderr = (stderr + c).slice(-4000); });
      child.on('error', (e) => { stderr += e.message; resolve(-1); });
      child.on('close', resolve);
      child.stdin.on('error', () => { /* agent exited early; reported through the exit code */ });
      child.stdin.end(prompt);
    });
    clearTimeout(timer); signals.forEach((s) => s.removeEventListener('abort', onAbort)); log.end();
    this.active.delete(id);

    const totals = [...usage.values()].reduce((t, u) => ({ input: t.input + (u.input_tokens || 0), output: t.output + (u.output_tokens || 0), cacheRead: t.cacheRead + (u.cache_read_input_tokens || 0), cacheWrite: t.cacheWrite + (u.cache_creation_input_tokens || 0) }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    let costUsd; let estimated = false;
    if (final) {
      const models = Object.values(final.modelUsage ?? {});
      const sum = (k) => models.reduce((n, m) => n + (m[k] || 0), 0);
      if (models.length) Object.assign(totals, { input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens') });
      costUsd = final.total_cost_usd ?? 0;
    } else {
      const price = PRICES[Object.keys(PRICES).find((k) => role.model.includes(k)) ?? 'opus'];
      costUsd = (totals.input * price[0] + totals.output * price[1] + totals.cacheRead * price[2] + totals.cacheWrite * price[3]) / 1e6;
      estimated = true;
    }

    const output = final?.structured_output;
    const status = stopped ?? (output ? 'ok' : isRateLimit(final) ? 'rate_limited' : final?.subtype === 'error_max_budget_usd' ? 'run_budget' : 'error');
    const error = status === 'ok' ? null : String(final?.result || stderr.trim() || `exit code ${code}`).slice(0, 500);
    appendJsonl(product.file('ledger.jsonl'), { ts: now(), runId: id, role: role.role, model: role.model, story, status, ...totals, peakContext, costUsd, ...(estimated && { estimated }), turns: info.turns, ms: Date.now() - started, ...(error && { error }) });
    product.event('agent', `${role.role} finished${story ? ` on ${story}` : ''}: ${status}${error ? ` (${error.slice(0, 160)})` : ''}`, { runId: id, returned: returned(output) });
    if (status === 'aborted') throw new AbortedError('Stopped');
    // Nothing a retry can fix: the CLI is missing or not signed in.
    if (status === 'error' && (code === -1 || /not logged in|invalid api key|authentication|\/login/i.test(error))) throw new Error(`Cannot start agents: ${error}`);
    return { status, output, error, id };
  }
}
