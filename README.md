# App factory

Turns high-level requirements into running, monitored apps. Each product is its own line in `products/<name>/`, and one controller runs all lines side by side with a shared pool of agents.

[See a recorded run](https://peteriron.github.io/agentic-ai-app-builder/)

```sh
alias factory="node $PWD/bin/factory.mjs"
factory new "Recipe box" --file requirements.md --budget 15
factory run          # prints the dashboard link, then works until you press Ctrl+C
factory --help       # approve, feedback, change, retry, pause, budget, delete ...
```

Needs Node 22+, git and a signed-in [Claude Code](https://code.claude.com) CLI. There are no npm dependencies. Agents use your Claude Code account, so runs count against your plan or API bill.

## The line

| Stage | Who | What happens |
|---|---|---|
| 1 Slice | slicer | Requirements become a brief, an architecture and small vertical stories with dependencies |
| 2 Prototype | prototyper | One clickable page. You approve it or send feedback (`--auto` skips this) |
| 3 Build | builders, fixer | Independent stories run in parallel, each in its own git worktree. A story merges only if lint, build and tests pass on top of the latest main |
| 4 Verify | scanners, then quality, security and compliance reviewers in parallel | Critical and high findings become fix stories and go back to 3. The rest goes to `BACKLOG.md` |
| 5 Package | releaser | Release files, then a clean build from committed source, and an SBOM for npm apps |
| 6 Deploy and monitor | no agent | Health-checked release, then health and error-log checks |
| 7 Repair | diagnoser | An incident becomes a story with a regression test and goes back to 3 |

Orchestration is ordinary code in `src/pipeline.mjs`, so coordinating costs no tokens.

## Watch it work

The factory floor on the dashboard shows the orchestrator, its agents and the work moving between them. Documents travel down to an agent when it starts and its result travels back. Story chips show what is waiting, with an agent, being checked, merged or stuck. Click an agent to see what it was given, its steps and how full its context is. Click the orchestrator for its latest decisions.

Choose Replay to play back any product from `events.jsonl`, with long waits shortened. Runs recorded before this feature replay too, but without the list of documents handed over. With reduced motion turned on in your system settings, the floor updates without movement.

## How context stays small

- Every agent is a new process that does one task and exits. Nothing carries over except files.
- The orchestrator hands each agent only the brief, the architecture, its own story and the hand-offs of the stories it depends on, capped at about 6,000 tokens (`contextPackChars`).
- Agents return small typed results. Hand-offs are limited to 120 words.
- Agents get only the tools and skills their role needs, and none of your personal Claude setup.
- Failed command output is reduced to the failing lines before an agent sees it.
- Scanners run first. Re-checks see only new changes, and only reviewers with open findings run again, plus security.
- An agent that passes `contextLimitTokens` is stopped, and a fresh one continues from its files.

## Files per product

`product.json` is the state and `STATUS.md` the readable version. `BRIEF.md`, `ARCHITECTURE.md`, `PROTOTYPE.md`, `stories/`, `handoffs/`, `reports/` and `incidents/` carry the work between agents. `ledger.jsonl` records tokens and cost per run, `runs/` holds full transcripts, and `app/` is the app's own git repository. `products/MASTER.md` covers all lines. Stop at any time; the next `factory run` picks up from these files.

Delete a product with the button on the dashboard or `factory delete <product>`. Its agents and local app stop, and its folder moves to `products/.trash/`. Move the folder back to `products/<name>/` to restore it, or remove it from there to free the space. An app you deployed to your own platform stays online.

## Settings

- `agents/<role>.md`: model, effort, spending cap per run, tools, skills and instructions
- `factory.config.json`: parallelism, retries, limits, network allow-list
- `"theme"` in `factory.config.json`: the house style for new products, from `themes/<name>/`. `theme.css` and `theme.js` are copied into every prototype and app, and `GUIDE.md` tells agents how to use them. Use `""` to let agents design each app themselves. Existing products keep their look until you run `factory restyle <product>`.
- Deploy to your own platform: `factory new ... --deploy-command "npx wrangler deploy" --deploy-url https://...`. This runs your command outside the sandbox with your credentials, so every release waits for your approval. The default target runs the app on this Mac for as long as the controller runs.
- Install `gitleaks`, `semgrep` and `trivy` for deeper scans. They are picked up automatically from `.cache/bin` or your `PATH`, and listed as skipped when missing. `.cache/` is not in git, so each clone needs its own copy.

## Safety limits

Agent commands and agent-written code run in a macOS sandbox. They can write only to their own work folder, temporary folders and a package cache, cannot read common credential folders, and do not inherit your shell's tokens when tests, builds and apps run. Agent commands reach only allow-listed hosts. Installs and the locally deployed app do have open network access. This limits mistakes; it is not a hard boundary against hostile code. On Linux, run the factory in a container.

Lines stop and ask for you when the budget is used up, a story fails three times, findings survive three rounds of fixes, or there are more than three incidents in a day. Reviews support a compliance decision. They are not a certification.

## Skills from GitHub

Pinned by commit and checksum in `skills/skills.lock.json`, each with its licence. `npm run sync-skills` checks them; add `-- --update` to move the pins, then review the diff.

| Skill | Source | Agent |
|---|---|---|
| to-tickets, prototype, tdd, diagnosing-bugs | mattpocock/skills | slicer, prototyper, builder, fixer |
| frontend-design | anthropics/skills | prototyper |
| code-review, security-review | getsentry/skills | quality, security |
| verification-before-completion | obra/superpowers | releaser |

The terse-output rules in `agents/_shared.md` are a short adaptation of the idea behind juliusbrussee/caveman.

## Sample page

`npm run build-pages -- <product>` writes a read-only recording of a product to `docs/`, which GitHub Pages serves. It publishes that product's documents and its full activity log, so only use it for products you want public.

## Tests

`npm test` runs the real controller, git, sandbox and deploy code against a scripted stand-in for Claude, so it costs nothing.

## Licence

[MIT](LICENSE). The third-party skills in `skills/` keep their own licences, which are included in each folder.
