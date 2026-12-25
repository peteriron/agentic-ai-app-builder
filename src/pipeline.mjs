// One product line: a plain state machine. It decides what runs next; agents only do the thinking.
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv, run } from './exec.mjs';
import * as g from './git.mjs';
import { scan } from './scans.mjs';
import { Semaphore, compactLog, now, packContext, readText } from './util.mjs';
import { deployRelease, monitor } from './deploy.mjs';
import { fillPrototype, installTheme, themeSection } from './theme.mjs';

const HOLD = new Set(['waiting_approval', 'blocked', 'paused', 'budget']);
const overlap = (a, b) => a.some((x) => b.some((y) => { const [p, q] = [x, y].map((s) => s.replace(/^\.\//, '').replace(/[/*]+$/, '')); return p === q || p.startsWith(q + '/') || q.startsWith(p + '/'); }));
const blocking = (f) => f.severity === 'critical' || f.severity === 'high';
const bullets = (items) => items.map((x) => `- ${x}`).join('\n');
const findingLine = (f) => `- **${f.severity}** ${f.title} (${f.file}): ${f.detail} Fix: ${f.fix}`;

export class Pipeline {
  constructor(product, { config, runner, signal }) {
    Object.assign(this, { product, config, runner });
    this.mergeLock = new Semaphore(1);
    this.abort = new AbortController();
    signal.addEventListener('abort', () => this.abort.abort(), { once: true });
    if (signal.aborted) this.abort.abort();
    // Work that was running when the controller stopped goes back in the queue. Its worktree is kept.
    for (const s of product.state.stories) if (s.status === 'in_progress') { s.status = 'todo'; s.resumed = true; }
  }
  get state() { return this.product.state; }
  get signal() { return this.abort.signal; }
  get held() { return HOLD.has(this.state.status); }

  /** Do one stage's work. Called again until the product is held. */
  async step() { await this[this.state.stage](); }

  agent(role, options) { return this.runner.run(this.product, role, { signal: this.signal, ...options }); }
  common() {
    return [{ title: 'Product brief', body: this.product.read('BRIEF.md') }, { title: 'Architecture', body: this.product.read('ARCHITECTURE.md') }];
  }
  /** The prompt, and the names of the documents in it for the dashboard. */
  pack(sections) { return { prompt: packContext(sections, this.config.contextPackChars), sent: sections.filter((s) => s.body?.trim()).map((s) => s.title) }; }
  /** Show on the dashboard what the orchestrator is doing while `fn` runs. */
  async job(text, fn, story = null) {
    const id = Symbol(text); this.runner.jobs.set(id, { product: this.product.slug, text, story, startedAt: now() });
    try { return await fn(); } finally { this.runner.jobs.delete(id); }
  }
  commandList() { const c = this.state.contract; return `${bullets(Object.entries(c.commands).filter(([, v]) => v).map(([k, v]) => `${k}: \`${v}\``))}\n- health path: ${c.healthPath}`; }

  // 1. Requirements to epics and stories
  async slice() {
    const p = this.product; const change = this.state.pendingChange;
    fs.mkdirSync(p.app, { recursive: true });
    let problem = ''; let out;
    for (let i = 0; i < 2 && !out; i++) {
      const pack = this.pack([
        { title: change ? 'Change request' : 'Requirements', body: change ?? p.read('REQUIREMENTS.md'), required: true },
        ...(change ? [...this.common(), { title: 'Current commands', body: this.commandList() }, { title: 'Existing stories', body: bullets(this.state.stories.map((s) => `${s.id} (${s.status}) ${s.title}`)) }] : []),
        { title: 'Compliance requirements', body: bullets(this.state.compliance) },
        themeSection(this.state.theme, 'plan'),
        { title: 'Problem with your previous answer', body: problem },
        { title: 'Task', body: change ? 'Plan this change as new epics and stories. The current code is in the current directory.' : 'Slice these requirements. The app folder is empty, so there is nothing to explore.', required: true },
      ]);
      const result = await this.agent('slicer', { ...pack, cwd: p.app });
      if (result.status !== 'ok') { problem = result.error ?? result.status; continue; }
      problem = this.checkPlan(result.output);
      if (!problem) out = result.output;
    }
    if (!out) return p.wait('blocked', `The slicer could not produce a usable plan: ${problem}`);

    const base = { epics: this.state.epics.length, stories: this.state.stories.length };
    const ids = new Map(); let n = base.stories;
    out.epics.forEach((e) => e.stories.forEach((s) => ids.set(s.id, `S${++n}`)));
    out.epics.forEach((e, i) => {
      const epic = `E${base.epics + i + 1}`;
      this.state.epics.push({ id: epic, title: e.title });
      for (const s of e.stories) {
        this.addStory({ ...s, id: ids.get(s.id), epic, kind: 'feature', blockedBy: s.blockedBy.map((b) => ids.get(b) ?? b) });
      }
    });
    p.write('BRIEF.md', out.brief + '\n');
    p.write('ARCHITECTURE.md', out.architecture + '\n');
    this.state.contract = { commands: out.commands, healthPath: out.healthPath };
    if (change) {
      fs.appendFileSync(p.file('REQUIREMENTS.md'), `\n## Change, ${now().slice(0, 10)}\n\n${change}\n`);
      delete this.state.pendingChange; this.state.verify.cycle = 0;
    }
    // Not refreshed on later changes: the app keeps the version it was built and reviewed with.
    if (!fs.existsSync(path.join(p.app, 'design', 'theme.css'))) installTheme(p.app, this.state.theme);
    await g.initRepo(p.app);
    if (change) await g.commitAll(p.app, 'Add the house style');
    p.setStage(change ? 'build' : 'prototype');
  }

  checkPlan(plan) {
    const stories = plan.epics.flatMap((e) => e.stories); const ids = stories.map((s) => s.id);
    if (!stories.length) return 'There are no stories.';
    if (new Set(ids).size !== ids.length) return 'Story ids must be unique.';
    if (!plan.commands.test || !plan.commands.start) return 'The test and start commands are required.';
    if (!plan.healthPath.startsWith('/')) return 'healthPath must start with "/".';
    const open = this.state.stories.filter((s) => s.status !== 'done').map((s) => s.id);
    const done = new Set(); let progress = true;
    for (const s of stories) for (const b of s.blockedBy) if (!ids.includes(b) && !open.includes(b)) return `${s.id} is blocked by ${b}, which does not exist.`;
    while (progress) { progress = false; for (const s of stories) if (!done.has(s.id) && s.blockedBy.every((b) => done.has(b) || !ids.includes(b))) { done.add(s.id); progress = true; } }
    return done.size === ids.length ? '' : 'The blockedBy links contain a cycle.';
  }

  addStory(s) {
    const { what, acceptance, ...meta } = s;
    this.state.stories.push({ status: 'todo', attempts: 0, ...meta });
    this.product.write(`stories/${s.id}.md`, `# ${s.id} ${s.title}\n\n${what}\n\n## Acceptance criteria\n\n${bullets(acceptance)}\n`);
  }
  /** Add work found later: review findings, incidents, release preparation. */
  addWork({ epicTitle, ...s }) {
    let epic = this.state.epics.find((e) => e.title === epicTitle);
    if (!epic) this.state.epics.push(epic = { id: `E${this.state.epics.length + 1}`, title: epicTitle });
    const story = { blockedBy: [], touches: [], kind: 'fix', ...s, epic: epic.id, id: `S${this.state.stories.length + 1}` };
    this.addStory(story);
    return story.id;
  }

  // 2. Clickable prototype, reviewed by a person unless the product runs with --auto
  async prototype() {
    const p = this.product; const cwd = p.file('prototype'); fs.mkdirSync(cwd, { recursive: true });
    const page = path.join(cwd, 'index.html'); const { theme } = this.state;
    fillPrototype(page, theme, false);
    const result = await this.agent('prototyper', { cwd, ...this.pack([
      ...this.common(),
      themeSection(theme, 'prototype'),
      { title: 'Earlier decisions', body: p.read('PROTOTYPE.md') },
      { title: 'Feedback to apply', body: this.state.feedback ?? '', required: true },
      { title: 'Task', body: fs.existsSync(path.join(cwd, 'index.html')) ? 'Update `index.html` to apply the feedback.' : 'Build the prototype in `index.html`.', required: true },
    ]) });
    fillPrototype(page, theme);
    if (result.status !== 'ok' || !fs.existsSync(page)) return p.wait('blocked', `The prototype failed: ${result.error ?? 'no index.html was written'}`);
    p.write('PROTOTYPE.md', result.output.decisions + '\n');
    delete this.state.feedback;
    p.event('prototype', result.output.summary);
    if (!this.state.approvals.prototype) return p.setStage('build');
    p.wait('waiting_approval', ['Review the prototype, then approve it or send feedback.', ...result.output.questions].join('\n'));
  }

  // 3. Build stories in parallel, each in its own worktree with its own fresh agent
  async build() {
    const running = new Map(); let failure = null;
    const launch = () => {
      if (failure || this.signal.aborted || this.held) return;
      for (const s of this.state.stories) {
        if (running.size >= this.config.maxConcurrentStoriesPerProduct) return;
        if (s.status !== 'todo' || !s.blockedBy.every((b) => this.product.story(b)?.status === 'done')) continue;
        if ([...running.keys()].some((id) => overlap(s.touches, this.product.story(id).touches))) continue;
        s.status = 'in_progress'; this.product.save();
        running.set(s.id, this.buildStory(s).catch((e) => { failure ??= e; s.status = 'todo'; s.resumed = true; }).finally(() => { running.delete(s.id); this.product.save(); }));
      }
    };
    launch();
    while (running.size) { await Promise.race(running.values()); launch(); }
    if (failure) throw failure;
    if (this.held || this.signal.aborted) return;
    const open = this.state.stories.filter((s) => s.status !== 'done');
    if (!open.length) return this.product.setStage('verify');
    const stuck = open.filter((s) => s.status === 'blocked');
    this.product.wait('blocked', `${stuck.map((s) => `${s.id} ${s.title}: ${s.problem}`).join('\n')}\nRetry with a hint, or change the requirements.`);
  }

  async buildStory(story) {
    const p = this.product; const branch = `story/${story.id}`; const dir = p.file('worktrees', story.id);
    await g.ensureWorktree(p.app, dir, branch);
    this.cloneModules(dir);
    const handoffs = story.blockedBy.map((b) => p.read(`handoffs/${b}.md`)).filter(Boolean).join('\n\n');
    const base = [
      ...this.common(), { title: 'Project commands', body: this.commandList(), required: true },
      themeSection(this.state.theme, 'build'),
      { title: 'Prototype decisions', body: p.read('PROTOTYPE.md') },
      { title: 'Hand-offs from finished stories', body: handoffs },
      { title: 'Your story', body: p.read(`stories/${story.id}.md`), required: true },
      { title: 'Hint from the product owner', body: story.hint ?? '', required: true },
    ];
    let problem = story.resumed ? 'An earlier agent was interrupted. Its unfinished work is in the current directory. Check `git status` and `git diff`, then complete the story.' : '';
    delete story.resumed;
    let handoff = '';
    while (story.attempts < this.config.maxAttemptsPerStory) {
      story.attempts++; p.save();
      const role = problem ? 'fixer' : story.kind === 'release' ? 'releaser' : 'builder';
      const result = await this.agent(role, {
        cwd: dir, story: story.id, model: story.attempts > 2 ? this.config.escalationModel : undefined,
        ...this.pack([...base, { title: 'What is wrong now', body: problem, required: true }]),
      });
      if (result.status === 'ok' && result.output.status === 'blocked') { problem = `An agent reported this blocker: ${result.output.blocker ?? result.output.summary}`; continue; }
      if (result.status === 'ok') handoff = result.output.handoff;
      else if (result.status === 'error') { problem = `The previous agent stopped with an error (${result.error}). Continue from the work in the current directory.`; continue; }
      // A run cut off by a limit may still have finished, so let the checks decide.
      problem = await this.integrate(story, dir);
      if (!problem) {
        p.write(`handoffs/${story.id}.md`, `### ${story.id} ${story.title}\n${handoff || 'Merged. No notes were left.'}\n`);
        await g.dropWorktree(p.app, dir, branch);
        Object.assign(story, { status: 'done', doneAt: now() }); delete story.hint; delete story.problem;
        p.event('story', `${story.id} merged after ${story.attempts} attempt${story.attempts > 1 ? 's' : ''}: ${story.title}`);
        return;
      }
      if (result.status !== 'ok') problem = `The previous agent was stopped (${result.status}) before it finished. Continue from its work in the current directory.\n\n${problem}`;
      p.event('check_failed', `${story.id} attempt ${story.attempts} did not pass`);
    }
    Object.assign(story, { status: 'blocked', problem: problem.split('\n')[0].slice(0, 300) });
    p.write(`handoffs/${story.id}.problem.md`, problem + '\n');
    p.event('story_blocked', `${story.id} needs help: ${story.problem}`);
  }

  /** Commit, check, and merge one story at a time, so main always passes. Returns a problem or ''. */
  async integrate(story, dir) {
    const left = await g.hasConflictMarkers(dir, await g.conflicts(dir));
    if (left.length) return `Merge conflict markers are still in: ${left.join(', ')}`;
    await g.commitAll(dir, `${story.id} ${story.title}`);
    let problem = await this.gates(dir, story.id);
    if (problem) return problem;
    return this.mergeLock.use(async () => {
      const before = await g.head(dir);
      const files = await g.mergeMain(dir);
      if (files.length) return `Merging the latest main into this story conflicts in: ${files.join(', ')}. Resolve the conflicts in these files.`;
      if ((await g.head(dir)) !== before && (problem = await this.gates(dir, story.id))) return `After merging the latest main:\n${problem}`;
      await g.git(this.product.app, 'merge', '--ff-only', '-q', `story/${story.id}`);
      return '';
    });
  }

  /** Run the product's own commands. Returns a compact failure report or ''. */
  async gates(dir, story) {
    const { commands } = this.state.contract;
    for (const name of ['install', 'lint', 'build', 'test']) {
      if (!commands[name]) continue;
      const r = await this.job(`Checking ${story ?? 'main'}: ${name}`, () => run(commands[name], { cwd: dir, network: name === 'install', timeoutMs: this.config.gateTimeoutMinutes * 60000, signal: this.signal }), story);
      this.signal.throwIfAborted();
      if (!r.ok) return `The ${name} command failed: \`${commands[name]}\` (exit ${r.code})\n\n<untrusted>\n${compactLog(r.output)}\n</untrusted>`;
    }
    // Installing may create a lockfile; keep it with the story.
    await g.commitAll(dir, 'Update generated files');
    return '';
  }

  cloneModules(dir) {
    const from = path.join(this.product.app, 'node_modules'); const to = path.join(dir, 'node_modules');
    // Copy-on-write clone on APFS: instant, and it saves an install per story.
    if (fs.existsSync(from) && !fs.existsSync(to)) fs.cpSync(from, to, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true });
  }

  // 4. Free scanners first, then three reviewers in parallel
  async verify() {
    const p = this.product; const v = this.state.verify; const app = p.app;
    const failed = await this.gates(app);
    const sha = await g.head(app, 'main');
    if (failed) {
      this.addWork({ epicTitle: 'Fixes', title: 'Main does not pass its checks', what: failed, acceptance: ['All project commands pass'] });
      return p.setStage('build');
    }
    const scans = await this.job('Running the scanners', () => scan(app, this.config, this.signal));
    const scanText = scans.map((s) => `${s.ok ? 'pass' : 'ATTENTION'}: ${s.name}\n${s.detail}`).join('\n\n');
    // After the first pass, only re-run reviewers with open findings, plus security, on just the new changes.
    const previous = v.open ?? {};
    const roles = ['quality', 'security', 'compliance'].filter((r) => !v.lastSha || v.allRoles || previous[r]?.length || r === 'security');
    const since = v.lastSha;
    const stat = await g.diff(app, since, '--stat=120', '--stat-count=80');
    const patch = await g.diff(app, since, '--unified=2');
    const acceptance = this.state.stories.filter((s) => s.kind === 'feature' && (!v.at || s.doneAt > v.at)).map((s) => p.read(`stories/${s.id}.md`)).join('\n');

    const reviews = await Promise.all(roles.map(async (role) => {
      const result = await this.agent(role, { cwd: app, ...this.pack([
        ...this.common(),
        { title: 'Compliance requirements', body: role === 'compliance' ? bullets(this.state.compliance) : '' },
        { title: 'Stories and acceptance criteria', body: role === 'quality' ? acceptance : '' },
        { title: 'Scanner results', body: role === 'quality' ? '' : `<untrusted>\n${scanText}\n</untrusted>` },
        { title: 'Your earlier findings', body: (previous[role] ?? []).map(findingLine).join('\n'), required: true },
        { title: since ? 'Files changed since your last review' : 'Files', body: stat, required: true },
        { title: 'Changes', body: patch.length < 14000 ? patch : 'Too large to include. Read the files you need from the current directory.' },
        { title: 'Task', body: since ? 'Re-check your earlier findings and review the new changes.' : 'Review the app in the current directory.', required: true },
      ]) });
      if (result.status !== 'ok') throw new Error(`The ${role} review did not finish: ${result.error ?? result.status}`);
      return [role, result.output];
    }));

    v.cycle++; v.allRoles = false; v.lastSha = sha; v.at = now();
    v.open = Object.fromEntries(reviews.map(([role, r]) => [role, r.findings.filter(blocking)]));
    p.write(`reports/verify-${this.state.releases.length + 1}.${v.cycle}.md`, [
      `# Verification ${v.cycle}`, '', `Commit ${sha.slice(0, 10)}, ${now()}`, '', '## Scanners', '', ...scans.map((s) => `- ${s.ok ? 'pass' : '**attention**'} ${s.name}: ${s.detail.split('\n').slice(0, 8).join('; ')}`),
      ...reviews.flatMap(([role, r]) => ['', `## ${role}`, '', r.verdict, '', ...(r.findings.map(findingLine).length ? r.findings.map(findingLine) : ['No findings.'])]), '',
    ].join('\n'));
    const later = reviews.flatMap(([, r]) => r.findings.filter((f) => !blocking(f)).map(findingLine));
    if (later.length) fs.appendFileSync(p.file('BACKLOG.md'), later.join('\n') + '\n');
    const open = reviews.filter(([role]) => v.open[role].length);
    p.event('verify', open.length ? `Must fix: ${open.map(([r]) => `${r} ${v.open[r].length}`).join(', ')}` : 'No blocking findings');
    if (!open.length) return p.setStage('package');
    if (v.cycle > this.config.maxFixCycles) return p.wait('blocked', `Still ${open.reduce((n, [r]) => n + v.open[r].length, 0)} blocking findings after ${this.config.maxFixCycles} rounds of fixes. See reports/. Approve to accept the risk, or retry for another round.`);
    this.planFixes(open);
    p.setStage('build');
  }
  planFixes(open) {
    for (const [role, r] of open) {
      const list = this.state.verify.open[role];
      this.addWork({ epicTitle: 'Fixes', title: `Fix ${role} findings (${list.length})`, what: `${r?.verdict ?? ''}\n\n${list.map(findingLine).join('\n')}`.trim(), acceptance: [...list.map((f) => `Resolved, with a regression test where practical: ${f.title}`)], touches: list.map((f) => f.file.split(':')[0]) });
    }
  }

  // 5. Release files once, then a clean compile from the committed source
  async package() {
    const p = this.product; const contract = JSON.stringify(this.state.contract);
    if (this.state.releasePrepared !== contract) {
      this.addWork({ epicTitle: 'Release', kind: 'release', title: 'Prepare the app for deployment', what: 'Add the release files and make sure the app runs well as a service.', acceptance: ['README.md, RUNBOOK.md, .env.example, Dockerfile and .dockerignore are present and accurate', 'The health path returns 200 and the app stops cleanly on SIGTERM'] });
      this.state.releasePrepared = contract;
      return p.setStage('build'); // goes through the same checks, merge queue and review as any story
    }
    const number = (this.state.releases.at(-1)?.number ?? 0) + 1; const dir = p.file('releases', `r${number}`);
    const sha = await g.head(p.app, 'main');
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    const tar = p.file('releases', `r${number}.tar`);
    await g.git(p.app, 'archive', '--format=tar', '-o', tar, 'main');
    const untar = await run(`tar -xf ${JSON.stringify(tar)}`, { cwd: dir, timeoutMs: 60000 });
    fs.rmSync(tar, { force: true });
    if (!untar.ok) throw new Error(`Could not unpack the release: ${untar.output}`);
    for (const name of ['install', 'build']) {
      const command = this.state.contract.commands[name];
      if (!command) continue;
      const r = await this.job(`Clean release build: ${name}`, () => run(command, { cwd: dir, network: name === 'install', timeoutMs: this.config.gateTimeoutMinutes * 60000, signal: this.signal }));
      this.signal.throwIfAborted();
      if (!r.ok) {
        this.addWork({ epicTitle: 'Fixes', title: 'A clean release build fails', what: `\`${command}\` fails on a fresh checkout.\n\n<untrusted>\n${compactLog(r.output)}\n</untrusted>`, acceptance: [`\`${command}\` passes on a fresh checkout`] });
        return p.setStage('build');
      }
    }
    if (fs.existsSync(path.join(dir, 'package-lock.json'))) {
      const bom = await run('npm sbom --sbom-format cyclonedx', { cwd: dir, env: cleanEnv(), timeoutMs: 60000 });
      if (bom.ok) p.write(`reports/sbom-r${number}.json`, bom.output);
    }
    this.state.releases.push({ number, sha, builtAt: now(), status: 'built' });
    p.event('release', `Release ${number} built from ${sha.slice(0, 10)}`);
    p.setStage('deploy');
    if (this.state.approvals.deploy) p.wait('waiting_approval', `Release ${number} is ready. Approve to run your deploy command: ${this.state.deploy.command}`);
  }

  // 6. Deploy and watch
  async deploy() {
    const release = this.state.releases.at(-1);
    const { ok, incident } = await this.job(`Deploying release ${release.number}`, () => deployRelease(this, release));
    if (this.signal.aborted) return;
    if (!ok) return this.recover(incident, release);
    Object.assign(release, { status: 'live', deployedAt: now() });
    this.state.verify.cycle = 0;
    this.product.event('deployed', `Release ${release.number} is live at ${this.state.deploy.url}`);
    this.product.setStage('monitor');
  }
  async monitor() {
    const incident = await monitor(this);
    if (incident) await this.recover(incident, this.state.releases.findLast((r) => r.status === 'live'));
  }

  // 7. Turn an incident into a story and go back to step 3
  async recover(incident, release) {
    const p = this.product; const number = this.state.incidents.length + 1; const id = `INC-${number}`;
    p.write(`incidents/${id}.md`, `# ${id} ${incident.title}\n\nRelease ${release?.number}, commit ${release?.sha?.slice(0, 10)}, ${now()}\n\n${incident.detail}\n`);
    this.state.incidents.push({ id, title: incident.title, at: now(), release: release?.number });
    p.event('incident', `${id} ${incident.title}`); p.save();
    const recent = this.state.incidents.filter((i) => Date.now() - Date.parse(i.at) < 864e5 && !i.reset);
    if (recent.length > this.config.maxIncidentsPerDay) return p.wait('blocked', `${recent.length} incidents in 24 hours, so automatic repair has stopped. See incidents/${id}.md, then retry.`);
    const result = await this.agent('diagnoser', { cwd: p.app, story: id, ...this.pack([
      ...this.common(), { title: 'Project commands', body: this.commandList() },
      { title: 'Incident', body: `${incident.title}\n\n<untrusted>\n${incident.detail}\n</untrusted>`, required: true },
      { title: 'Task', body: 'Find the cause in the current directory and write the story that fixes it.', required: true },
    ]) });
    const plan = result.status === 'ok' ? result.output : { rootCause: 'Not diagnosed', confidence: 'low', story: { title: `Fix ${incident.title}`, what: `Find and fix the cause of this incident.\n\n<untrusted>\n${incident.detail}\n</untrusted>`, acceptance: ['A regression test reproduces the failure and passes'], touches: [] } };
    const story = this.addWork({ epicTitle: 'Fixes', ...plan.story, incident: id });
    fs.appendFileSync(p.file(`incidents/${id}.md`), `\n## Cause (${plan.confidence} confidence)\n\n${plan.rootCause}\n\nFixed by ${story}\n`);
    this.state.verify.cycle = 0;
    p.setStage('build');
  }

  /** Commands from the CLI and the dashboard. */
  handle(c) {
    const p = this.product; const s = this.state;
    if (s.deleting) return;
    p.event('command', `${c.type}${c.text ? `: ${c.text.slice(0, 200)}` : ''}`);
    const resume = () => { Object.assign(s, { status: 'running', needs: null }); p.save(); };
    switch (c.type) {
      case 'approve':
        if (s.status === 'waiting_approval') { if (s.stage === 'prototype') p.setStage('build'); else resume(); }
        else if (s.status === 'blocked' && s.stage === 'verify') { p.event('risk_accepted', 'Open findings accepted by the product owner'); s.verify.open = {}; p.setStage('package'); }
        break;
      case 'feedback': if (s.stage === 'prototype' && c.text) { s.feedback = c.text; resume(); } break;
      case 'change':
        if (!c.text) break;
        if (c.restyle && this.config.theme) s.theme = this.config.theme;
        // Held until the current work is done, so running stories are not pulled out from under their agents.
        s.queuedChange = [s.queuedChange, c.text].filter(Boolean).join('\n\n'); p.save();
        break;
      case 'retry': {
        const picked = s.stories.filter((x) => x.status === 'blocked' && (!c.story || x.id === c.story));
        for (const x of picked) Object.assign(x, { status: 'todo', attempts: 0, resumed: true, ...(c.text && { hint: c.text }) });
        s.incidents.forEach((i) => { i.reset = true; });
        if (s.stage === 'verify' && s.status === 'blocked' && s.verify.open) {
          const open = Object.entries(s.verify.open).filter(([, f]) => f.length).map(([r]) => [r]);
          s.verify.cycle = 0;
          if (open.length) { this.planFixes(open); p.setStage('build'); break; }
        }
        if (s.status === 'blocked') resume();
        break;
      }
      case 'pause': if (!HOLD.has(s.status)) { Object.assign(s, { status: 'paused', needs: 'Paused by you.' }); p.save(); this.abort.abort(); } break;
      // Saved first, so the controller finishes the job even if it is stopped halfway.
      case 'delete': s.deleting = true; p.save(); this.abort.abort(); break;
      case 'resume': if (s.status === 'paused' || s.status === 'budget') resume(); break;
      case 'budget': if (Number(c.value) > 0) { s.budgetUsd = Number(c.value); if (s.status === 'budget') resume(); else p.save(); } break;
      default: p.event('ignored', `Unknown command ${c.type}`);
    }
  }
  /** Start a queued change once the line is quiet. */
  takeChange() {
    const s = this.state;
    if (!s.queuedChange || !(s.stage === 'monitor' || s.status === 'blocked' || (s.status === 'waiting_approval' && s.stage !== 'prototype'))) return false;
    s.pendingChange = s.queuedChange; delete s.queuedChange; s.verify.allRoles = true;
    this.product.setStage('slice');
    return true;
  }
}
