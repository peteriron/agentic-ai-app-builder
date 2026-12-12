// What each agent must hand back. Small, typed results keep hand-offs short and machine-checkable.
const str = { type: 'string' };
const list = (items) => ({ type: 'array', items });
const obj = (properties, optional = []) => ({ type: 'object', properties, required: Object.keys(properties).filter((k) => !optional.includes(k)), additionalProperties: false });

const story = obj({
  id: { ...str, description: 'Local id: S1, S2, ...' }, title: str,
  what: { ...str, description: 'End-to-end behaviour from the user point of view, at most 80 words' },
  acceptance: list(str),
  blockedBy: { ...list(str), description: 'Ids of stories that must be merged first. Keep this minimal so stories can run in parallel.' },
  touches: { ...list(str), description: 'Folders or files this story will mostly change, relative to the app root' },
});
const finding = obj({ severity: { enum: ['critical', 'high', 'medium', 'low'] }, title: str, file: str, detail: { ...str, description: 'Evidence and impact, at most 60 words' }, fix: { ...str, description: 'What to change, at most 40 words' } });
const work = obj({
  status: { enum: ['done', 'blocked'] },
  summary: { ...str, description: 'One sentence: what changed' },
  handoff: { ...str, description: 'At most 120 words for agents building on this: public interfaces added, conventions set, pitfalls. No narration.' },
  blocker: { ...str, description: 'Only when blocked: what is missing' },
}, ['blocker']);
const review = obj({ verdict: { ...str, description: 'One or two sentences' }, findings: list(finding) });

export const SCHEMAS = {
  slicer: obj({
    brief: { ...str, description: 'Markdown, at most 250 words: users, problem, core flows, scope, out of scope, assumptions' },
    architecture: { ...str, description: 'Markdown, at most 300 words: stack, folder layout, data model, interfaces between parts, test approach' },
    commands: obj({ install: str, test: str, lint: str, build: str, start: str }),
    healthPath: { ...str, description: 'HTTP path that returns 200 when the app is up, e.g. /healthz' },
    epics: list(obj({ title: str, stories: list(story) })),
  }),
  prototyper: obj({ summary: str, decisions: { ...str, description: 'Markdown, at most 150 words: UI and flow decisions the builders must follow' }, questions: list(str) }),
  builder: work, fixer: work, releaser: work,
  quality: review, security: review, compliance: review,
  diagnoser: obj({ rootCause: str, confidence: { enum: ['high', 'medium', 'low'] }, story: obj({ title: str, what: str, acceptance: list(str), touches: list(str) }) }),
};
