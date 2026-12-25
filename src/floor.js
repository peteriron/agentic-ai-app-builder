// The factory floor: the orchestrator, its agents, and the work that moves between them.
// Inlined into dashboard.html. Live and replay draw the same picture: live from the state API, replay from events.jsonl.
const BAYS = { slice: ['slicer'], prototype: ['prototyper'], build: ['builder', 'fixer'], verify: ['quality', 'security', 'compliance'], package: ['releaser'], deploy: ['app'], monitor: ['diagnoser'] };
const ABOUT = {
  boss: 'Plain code, not an AI model. It decides what runs next, hands each agent only the documents it needs, checks and merges the result, and asks you when it is stuck.',
  slicer: 'Turns the requirements into a brief, an architecture and small stories.', prototyper: 'Makes one clickable page for you to review.',
  builder: 'Builds one story in its own copy of the code. Independent stories run side by side.', fixer: 'Takes over a story when its checks fail or it conflicts with other work.',
  quality: 'Reviews the code against the stories and their acceptance criteria.', security: 'Reviews the code and the scanner results for security problems.', compliance: 'Reviews the app against its compliance requirements.',
  releaser: 'Prepares the release files, such as the README, runbook and Dockerfile.', app: 'No agent works here. The orchestrator releases the app and checks its health.', diagnoser: 'Finds the cause of an incident and writes the story that fixes it.',
};
const CHECKED = new Set(['ok', 'context_limit', 'timeout', 'run_budget']); // the orchestrator checks the work after these results
const ENDS_LINE = new Set(['waiting_approval', 'blocked', 'budget']);

/** Agent events carry role, story and result in their message (see runner.mjs). Other events pass through. */
function agentEvent(e) {
  const m = e.type === 'agent' && e.message.match(/^(\w+) (started|finished)(?: on ([\w-]+))?(?:: (\w+))?/);
  return m ? { ...e, role: m[1], phase: m[2] === 'started' ? 'start' : 'end', story: m[3] ?? null, status: m[4] } : e;
}

/** Events with agent starts and finishes spelled out. Runs cut off by a crash get a finish, so nobody works forever. */
function readRun(events) {
  const out = []; const active = new Map();
  const cut = (match) => { for (const [id, a] of active) if (match(a)) { active.delete(id); out.push({ ...a, phase: 'end', status: 'interrupted', message: `${a.role} was interrupted${a.story ? ` on ${a.story}` : ''}` }); } };
  for (const e of events) {
    const x = agentEvent(e);
    if (e.type === 'stage') cut(() => true);
    else if (x.phase === 'start') { cut((a) => a.story === x.story && (a.story || a.role === x.role)); active.set(x.runId, x); } else if (x.phase === 'end' && !active.delete(x.runId)) continue;
    out.push(x);
  }
  return out;
}

/** What the floor looked like after the first `n` events of readRun(). */
function floorAt(run, n, stories) {
  const f = { stage: 'slice', status: 'running', said: '', agents: [], jobs: [] };
  const agents = new Map(); const status = new Map(); const checking = new Set(); const born = new Map();
  // Stories exist from the build stage in which they are first mentioned.
  let entered = 0;
  run.forEach((e, i) => { if (e.type === 'stage') entered = i; const id = e.story ?? (/^(story|check_failed)/.test(e.type) ? e.message.split(' ')[0] : null); if (id && !born.has(id)) born.set(id, entered); });
  for (const e of run.slice(0, n)) {
    f.at = e.ts; f.said = e.message; const id = e.message.split(' ')[0];
    if (e.type === 'stage') Object.assign(f, { stage: e.message.replace('Entered ', ''), status: 'running' });
    else if (ENDS_LINE.has(e.type)) f.status = e.type;
    else if (e.type === 'command') f.status = e.message === 'pause' ? 'paused' : 'running';
    else if (e.phase === 'start') { f.status = 'running'; agents.set(e.runId, { id: e.runId, role: e.role, story: e.story, startedAt: e.ts, sent: e.sent, promptChars: e.promptChars }); status.set(e.story, 'in_progress'); checking.delete(e.story); }
    else if (e.phase === 'end') { agents.delete(e.runId); if (CHECKED.has(e.status)) checking.add(e.story); else status.set(e.story, 'todo'); }
    else if (e.type === 'story') { status.set(id, 'done'); checking.delete(id); }
    else if (e.type === 'story_blocked') { status.set(id, 'blocked'); checking.delete(id); }
    else if (e.type === 'check_failed') checking.delete(id);
  }
  f.agents = [...agents.values()];
  f.stories = stories.filter((s) => (born.get(s.id) ?? Infinity) < n).map((s) => ({ ...s, status: checking.has(s.id) ? 'checking' : status.get(s.id) ?? 'todo' }));
  f.jobs = f.stories.filter((s) => s.status === 'checking').map((s) => ({ text: `Checking ${s.id}`, story: s.id }));
  return f;
}

/** Real waits run from seconds to days. Keep the rhythm, but squeeze it into something you can watch. */
const replayDelay = (a, b) => Math.min(2600, Math.max(350, (Date.parse(b.ts) - Date.parse(a.ts)) / 25));

const floor = (() => {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const ui = {}; const stations = new Map(); const slots = new Map(); const leaving = new Map(); const known = new Map();
  let slug = null; let chosen = false; let selected = 'boss'; let newest = null; let view = null;
  let replay = null; // { run, at, playing, speed, timer }
  const line = () => state.products.find((p) => p.slug === slug);
  const time = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`; };
  const clockNow = () => (replay ? Date.parse(view.at) : Date.now());

  function build() {
    const flip = (on, text, fn) => h('button', { type: 'button', 'aria-pressed': String(on), onclick: fn }, text);
    ui.pick = h('select', { 'aria-label': 'Product on the floor', onchange: () => { chosen = true; go(ui.pick.value); } });
    ui.live = flip(true, 'Live', () => setReplay(false)); ui.replay = flip(false, 'Replay', () => { if (!replay) setReplay(true); });
    ui.gear = h('span', { class: 'gear', 'aria-hidden': 'true' }); ui.name = h('button', { type: 'button', onclick: () => select('boss') }, 'Orchestrator'); ui.now = h('span', { class: 'boss-now' });
    ui.chips = h('div', { class: 'chips' }); ui.marker = h('span', { class: 'marker', 'aria-hidden': 'true' });
    ui.stops = STAGES.map(([id, text]) => h('span', { class: 'stop', 'data-stage': id }, text));
    ui.wires = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); ui.wires.setAttribute('class', 'wires'); ui.wires.setAttribute('aria-hidden', 'true');
    ui.bays = STAGES.map(([id]) => h('div', { class: 'bay' }));
    ui.set = h('div', { class: 'stage-set' }, ui.wires, h('div', { class: 'boss' }, h('div', { class: 'boss-top' }, ui.gear, ui.name, ui.now), ui.chips, h('div', { class: 'stops' }, ui.stops, ui.marker)), h('div', { class: 'bays' }, ui.bays));
    ui.scene = h('div', { class: 'scene' }, ui.set);
    ui.play = h('button', { type: 'button', class: 'primary', onclick: () => (replay.playing ? pause() : play()) });
    ui.seek = h('input', { type: 'range', min: 0, 'aria-label': 'Position in the recording', oninput: () => { pause(); jump(Number(ui.seek.value)); } });
    ui.speed = h('select', { 'aria-label': 'Replay speed', onchange: () => { if (replay) replay.speed = Number(ui.speed.value); } }, [1, 2, 4].map((n) => h('option', { value: n }, `${n}× speed`)));
    ui.when = h('span', { class: 'num muted' }); ui.player = h('div', { class: 'player', hidden: true }, ui.play, ui.seek, ui.speed, ui.when);
    ui.inspect = h('div', { class: 'inspect' });
    $('floor').append(h('div', { class: 'floor-bar' }, h('h2', { id: 'floor-title' }, 'Factory floor'), h('span', { class: 'grow' }), ui.pick, h('div', { class: 'switch', role: 'group', 'aria-label': 'Show' }, !DEMO && ui.live, ui.replay)), ui.scene, ui.player, ui.inspect);
    new ResizeObserver(wire).observe(ui.set);
    setInterval(tick, 1000);
  }

  /** Follow the line with agents at work, until someone picks one. */
  function follow() {
    const working = (p) => state.agents.some((a) => a.product === p.slug);
    if (line() && (chosen || replay || working(line()))) return;
    const next = state.products.find(working) ?? line() ?? state.products.find((p) => p.status === 'running' && p.stage !== 'monitor') ?? state.products[0];
    if (next && next.slug !== slug) reset(next.slug);
  }
  function reset(next) { slug = next; newest = null; view = null; selected = 'boss'; clear(); }
  function clear() { for (const l of leaving.values()) clearTimeout(l.timer); leaving.clear(); slots.clear(); known.clear(); ui.set.querySelectorAll('.packet').forEach((e) => e.remove()); }
  async function go(next) { const again = Boolean(replay); if (again) stopReplay(); reset(next); if (again) await setReplay(true); else update(); }

  function update() {
    if (!ui.set) build();
    follow(); $('floor').hidden = !line();
    if (!line()) return;
    ui.pick.hidden = state.products.length < 2;
    if ([...ui.pick.options].map((o) => o.value + o.text).join() !== state.products.map((p) => p.slug + p.name).join()) ui.pick.replaceChildren(...state.products.map((p) => h('option', { value: p.slug }, p.name)));
    ui.pick.value = slug;
    if (replay) return;
    const p = line(); const agents = state.agents.filter((a) => a.product === slug); const jobs = state.jobs.filter((j) => j.product === slug);
    const busy = new Set(agents.map((a) => a.story)); const checking = new Set(jobs.map((j) => j.story));
    const top = p.events[0] && JSON.stringify(p.events[0]);
    const seen = newest === null ? 0 : p.events.findIndex((e) => JSON.stringify(e) === newest); newest = top ?? '';
    const fresh = p.events.slice(0, seen < 0 ? p.events.length : seen).reverse();
    paint({ stage: p.stage, status: p.status, needs: p.needs, said: p.events[0]?.message ?? '', at: p.events[0]?.ts, agents, jobs, stories: p.stories.map((s) => ({ ...s, status: s.status === 'in_progress' && !busy.has(s.id) && checking.has(s.id) ? 'checking' : s.status })) });
    for (const e of fresh) move(agentEvent(e));
  }

  // Replay
  async function setReplay(on) {
    if (!on) { stopReplay(); clear(); newest = null; return update(); }
    const from = slug; let events;
    try { events = DEMO ? DEMO.timelines[slug] : await api('events/' + slug); } catch (e) { $('notice').textContent = e.message; return; }
    if (from !== slug) return;
    stopReplay(); clear(); replay = { run: readRun(events), at: 0, playing: false, speed: Number(ui.speed.value), timer: 0 };
    ui.seek.max = replay.run.length; ui.player.hidden = false; mark();
    if (still.matches) { pause(); jump(replay.run.length); } else { jump(0); play(); }
  }
  function stopReplay() { clearTimeout(replay?.timer); replay = null; ui.player.hidden = true; mark(); }
  function mark() { ui.live.setAttribute('aria-pressed', String(!replay)); ui.replay.setAttribute('aria-pressed', String(Boolean(replay))); }
  function play() { if (replay.at >= replay.run.length) jump(0); replay.playing = true; ui.play.textContent = 'Pause'; next(); }
  function pause() { clearTimeout(replay.timer); replay.playing = false; ui.play.textContent = replay.at >= replay.run.length ? 'Play again' : 'Play'; }
  function next() {
    const r = replay; if (r.at >= r.run.length) return pause();
    const wait = r.at ? replayDelay(r.run[r.at - 1], r.run[r.at]) : 500;
    r.timer = setTimeout(() => { if (replay !== r || !r.playing) return; r.at++; frame(); move(r.run[r.at - 1]); next(); }, wait / r.speed);
  }
  function jump(at) { clear(); replay.at = at; frame(); if (!replay.playing) pause(); }
  function frame() {
    const p = line(); const f = floorAt(replay.run, replay.at, p.stories); f.at ??= replay.run[0]?.ts ?? p.createdAt;
    ui.seek.value = replay.at; ui.seek.setAttribute('aria-valuetext', f.said || 'Start'); ui.when.textContent = new Date(f.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    paint(f);
  }

  // Drawing
  function seat(a) {
    if (slots.has(a.id)) return slots.get(a.id);
    const taken = new Set(slots.values()); let i = 0; while (taken.has(`${a.role}:${i}`)) i++;
    slots.set(a.id, `${a.role}:${i}`); return `${a.role}:${i}`;
  }
  function station(key) {
    let s = stations.get(key); if (s) return s;
    const role = key.split(':')[0]; const el = h('button', { type: 'button', class: 'station', onclick: () => select(key) });
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); ui.wires.append(path);
    s = { key, role, el, path, bay: Object.values(BAYS).findIndex((r) => r.includes(role)) };
    const bay = ui.bays[s.bay]; const order = (k) => BAYS[STAGES[s.bay][0]].indexOf(k.split(':')[0]) * 100 + Number(k.split(':')[1]);
    el.dataset.order = order(key); bay.insertBefore(el, [...bay.children].find((c) => Number(c.dataset.order) > order(key)) ?? null);
    stations.set(key, s); return s;
  }
  function paint(next) {
    view = next; const p = line();
    const seated = new Map();
    for (const a of view.agents) { known.set(a.id, a); seated.set(seat(a), { a }); }
    for (const [id, l] of leaving) if (!view.agents.some((a) => a.id === id)) seated.set(seat(l.a), l);
    for (const id of slots.keys()) if (!leaving.has(id) && !view.agents.some((a) => a.id === id)) slots.delete(id);
    const keys = new Set([...Object.values(BAYS).flat().map((r) => r + ':0'), ...seated.keys()]);
    for (const [key, s] of stations) if (!keys.has(key)) { s.el.remove(); s.path.remove(); stations.delete(key); if (selected === key) selected = 'boss'; }
    for (const key of keys) {
      const s = station(key); const sit = seated.get(key); const a = sit?.a; const done = sit?.status; s.agent = a;
      const deploying = s.role === 'app' && view.stage === 'deploy' && view.status === 'running';
      const good = done === 'ok'; const busy = (a && !done) || deploying;
      s.el.className = `station${busy ? ' busy' : ''}${done ? (good ? ' ok' : ' failed') : ''}`; s.el.setAttribute('aria-pressed', String(selected === key)); s.path.setAttribute('class', busy ? 'on' : '');
      const what = done ? (good ? `${a.story ?? 'Result'} handed back` : `Stopped: ${done.replaceAll('_', ' ')}`) : a ? [a.story, a.activity ?? p.stories.find((x) => x.id === a.story)?.title ?? 'Working'].filter(Boolean).join(', ') : s.role === 'app' ? (deploying ? 'Releasing and checking health' : view.stage === 'monitor' ? 'Live' : 'No agent needed') : 'Waiting for work';
      s.el.replaceChildren(h('span', { class: 'who' }, h('span', { class: 'gear busy', 'aria-hidden': 'true' }), s.role === 'app' ? 'app' : s.role, busy && a && h('time', { 'data-since': a.startedAt })), h('span', { class: 'what', title: what }, what));
      if (a?.context) { const bar = h('i'); bar.style.width = Math.min(100, 100 * a.context / state.contextLimit) + '%'; s.el.append(h('span', { class: 'meter' }, bar)); }
    }
    const held = view.status !== 'running'; const at = STAGES.findIndex(([id]) => id === view.stage);
    ui.stops.forEach((e, i) => { e.className = 'stop' + (i < at ? ' past' : ''); if (i === at) e.setAttribute('aria-current', 'step'); else e.removeAttribute('aria-current'); });
    ui.marker.className = 'marker ' + (view.status === 'blocked' ? 'bad' : held ? 'warn' : view.stage === 'monitor' ? 'good' : 'run');
    ui.gear.className = 'gear' + (view.jobs.length ? ' busy' : ''); ui.name.setAttribute('aria-pressed', String(selected === 'boss'));
    const label = held ? STATUS[view.status]?.[0] : ''; const words = view.jobs.length ? view.jobs.map((j) => j.text).join(' · ') : [label, view.needs ?? (view.agents.length ? `Waiting for ${view.agents.length === 1 ? 'an agent' : view.agents.length + ' agents'} to finish` : view.said)].filter(Boolean).join(': ');
    ui.now.textContent = words; ui.now.title = words;
    chips(); wire(); inspect(); tick();
  }
  function chips() {
    const have = new Map([...ui.chips.children].map((e) => [e.dataset.id, e]));
    for (const s of view.stories) {
      const words = { done: 'merged', in_progress: 'with an agent', checking: 'being checked', blocked: 'stuck', todo: 'to do' }[s.status];
      let e = have.get(s.id); have.delete(s.id);
      if (!e) ui.chips.append(e = h('button', { type: 'button', 'data-id': s.id, onclick: () => doc(slug, `stories/${s.id}.md`) }, s.id));
      e.className = 'chip ' + s.status; e.title = `${s.title} (${words})`; e.setAttribute('aria-label', `${s.id} ${s.title}, ${words}`);
    }
    have.forEach((e) => e.remove());
    if (!view.stories.length) ui.chips.replaceChildren(h('span', { style: 'color:var(--dim);font-size:13px' }, 'Stories appear here once the requirements are sliced.')); else ui.chips.querySelector('span')?.remove();
  }
  /** Each wire runs from the stage on the orchestrator to the agent's card. */
  function wire() {
    if (!view) return; const box = ui.set.getBoundingClientRect(); if (!box.width) return;
    for (const s of stations.values()) {
      const stop = ui.stops[s.bay].getBoundingClientRect(); const card = s.el.getBoundingClientRect();
      const x = stop.left - box.left + 13.5; const top = stop.bottom - box.top; const y = card.top - box.top + 22; const right = card.left - box.left;
      s.down = `M${x} ${top}V${y - 8}Q${x} ${y} ${x + 8} ${y}H${right}`; s.up = `M${right} ${y}H${x + 8}Q${x} ${y} ${x} ${y - 8}V${top}`; s.path.setAttribute('d', s.down);
    }
    const at = ui.stops[STAGES.findIndex(([id]) => id === view.stage)]; ui.marker.style.transform = `translateX(${at.offsetLeft}px)`;
    // On a narrow screen, keep the stage at work in view, but only when it changes so scrolling by hand is left alone.
    if (ui.shown !== view.stage) { ui.shown = view.stage; ui.scene.scrollTo({ left: at.offsetLeft - 20, behavior: still.matches ? 'auto' : 'smooth' }); }
  }

  // Movement: one event, one movement
  function move(e) {
    if (e.phase === 'start') return send(e, 'down', e.sent ? `${e.story ?? 'task'}, ${e.sent.length} documents` : e.story ?? 'task');
    if (e.phase === 'end') {
      const a = known.get(e.runId) ?? { id: e.runId, role: e.role, story: e.story, startedAt: e.ts };
      const l = { a: { ...a, returned: e.returned }, status: e.status ?? 'ok' };
      l.timer = setTimeout(() => { leaving.delete(e.runId); if (view) paint(view); }, 2400 / (replay?.speed ?? 1)); leaving.set(e.runId, l); paint(view);
      return send(e, 'up', `${l.status === 'ok' ? '✓' : '✕'} ${e.story ?? 'result'}`, l.status === 'ok' ? 'ok' : 'failed');
    }
    const chip = /^(story|story_blocked|check_failed)$/.test(e.type) && ui.chips.querySelector(`[data-id="${CSS.escape(e.message.split(' ')[0])}"]`);
    if (chip && !still.matches) chip.animate(e.type === 'story' ? [{ transform: 'scale(1)' }, { transform: 'scale(1.35)' }, { transform: 'scale(1)' }] : [0, -5, 5, -3, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 450, easing: 'ease-out' });
  }
  function send(e, way, text, tone = '') {
    const s = stations.get(slots.get(e.runId)); if (!s?.[way] || still.matches || document.hidden) return;
    const el = h('span', { class: 'packet ' + tone, 'aria-hidden': 'true' }, text); el.style.offsetPath = `path("${s[way]}")`; ui.set.append(el);
    el.animate([{ offsetDistance: '0%', opacity: 0 }, { opacity: 1, offset: .12 }, { opacity: 1, offset: .85 }, { offsetDistance: '100%', opacity: 0 }], { duration: 1300 / (replay?.speed ?? 1), easing: 'cubic-bezier(.45, 0, .3, 1)' }).finished.catch(() => {}).finally(() => el.remove());
  }
  function tick() { if (view) for (const e of ui.set.parentElement.parentElement.querySelectorAll('[data-since]')) e.textContent = time(clockNow() - Date.parse(e.dataset.since)); }

  // Details of whatever was clicked
  function select(key) { selected = key; paint(view); }
  function inspect() {
    const links = () => [...ui.inspect.querySelectorAll('button, ul')]; const focus = links().indexOf(document.activeElement); const scrolled = [...ui.inspect.querySelectorAll('ul')].map((e) => e.scrollTop);
    ui.inspect.replaceChildren(...(selected === 'boss' ? aboutBoss() : aboutAgent(stations.get(selected))));
    ui.inspect.querySelectorAll('ul').forEach((e, i) => { e.scrollTop = scrolled[i] || 0; }); if (focus >= 0) links()[focus]?.focus({ preventScroll: true });
  }
  const rows = (items) => h('ul', { tabindex: 0 }, items.map((e) => h('li', {}, h('time', {}, clock(e.ts)), e.message)));
  function aboutBoss() {
    const log = replay ? replay.run.slice(Math.max(0, replay.at - 12), replay.at).reverse() : line().events.slice(0, 12);
    return [h('div', {}, h('h3', {}, 'Orchestrator'), h('p', { class: 'muted' }, ABOUT.boss)), h('div', { class: 'wide' }, h('h3', {}, 'Latest decisions and results'), log.length ? rows(log) : h('p', { class: 'muted' }, 'Nothing yet.'))];
  }
  function aboutAgent({ role, agent: a }) {
    const p = line(); const intro = [h('h3', {}, role === 'app' ? 'App' : role[0].toUpperCase() + role.slice(1)), h('p', { class: 'muted' }, ABOUT[role])];
    if (!a) {
      const last = role !== 'app' && p.runs?.find((r) => r.role === role);
      return [h('div', {}, intro), h('div', { class: 'wide' }, last && [h('h3', {}, 'Most recent run'), h('p', {}, `${last.story ? last.story + ', ' : ''}${last.status.replaceAll('_', ' ')}, ${time(last.ms)}, ${money(last.costUsd)}`), h('p', { class: 'muted' }, `${last.turns} turns, largest context ${tokens(last.peakContext)} tokens`)])];
    }
    const story = p.stories.find((s) => s.id === a.story); const bar = h('i'); bar.style.width = Math.min(100, 100 * (a.context ?? 0) / state.contextLimit) + '%';
    return [
      h('div', {}, intro, story && h('p', { style: 'margin-top:10px' }, h('button', { class: 'link', type: 'button', onclick: () => doc(slug, `stories/${a.story}.md`) }, `${a.story} ${story.title}`)),
        a.context ? [h('div', { class: 'room' }, bar), h('p', { class: 'muted num' }, `${tokens(a.context)} of ${tokens(state.contextLimit)} context tokens, turn ${a.turns}, ${a.model}`)] : null),
      h('div', {}, h('h3', {}, 'Handed over by the orchestrator'), a.sent ? [h('ul', { tabindex: 0 }, a.sent.map((t) => h('li', {}, t))), h('p', { class: 'muted' }, `About ${tokens(Math.round(a.promptChars / 4))} tokens in total`)] : h('p', { class: 'muted' }, 'This run was recorded before hand-overs were logged.')),
      h('div', {}, a.returned ? [h('h3', {}, 'Handed back'), h('p', {}, a.returned)] : a.steps?.length ? [h('h3', {}, 'Steps'), rows(a.steps.toReversed().map((s) => ({ ts: s.at, message: s.text })))] : [h('h3', {}, 'Steps'), h('p', { class: 'muted' }, replay ? 'Steps show only while an agent runs live.' : 'Starting.')]),
    ];
  }
  return { update, replay: () => setReplay(true) };
})();
