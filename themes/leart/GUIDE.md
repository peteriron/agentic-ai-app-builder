The product owner chose this look, so it overrides general design advice. Only a visual style named in the requirements overrides it. Ready-made in `theme.css` and `theme.js`; spend effort on layout, wording and flow, not on restyling.

Character: calm slate blue, dark by default, rounded islands, one lime accent, system fonts. Lime means "main action" or "selected" and nothing else.

Page shell: `a.skip`; `header.site-head > .wrap` holding `a.brand`, `nav.site-nav > ul` (mark the current page with `aria-current="page"`) and `<button class="theme-toggle" type="button" data-theme-toggle>Dark mode</button>` (translate the label); `main`; `footer.site-foot > .wrap`. Put content in `.wrap`, forms and reading pages in `.wrap.narrow`.

Components:
- Opening: `.hero` for a public landing page only (put a `.wrap` inside), `.page-head` (`div` with h1 and p, then actions) for every working screen
- Layout: `.section`, `.grid`, `.split` (main plus side), `.stack`, `.row`, `.push`
- Surfaces: `.island` for the one main panel, `.card` for repeated items (`.featured` for at most one), `ul.list`, `.stat` (strong, span), `.empty`
- Actions: `.btn` once per view, others `.btn.secondary`, `.quiet`, `.danger`, plus `.small`; `.btn-row`
- Forms: `.field` (label, control, `.hint`, `.error`), `aria-invalid`, `label.check`, and `.choices > label.choice` around a radio for slots, sizes and amounts
- Feedback: `.notice` and `.badge` with `.good`, `.warn`, `.bad`; `progress`; `.table > table`; `td.num`; `details`; `dialog`

Rules:
- Extra CSS is for layout the theme lacks. Use its variables (`--surface`, `--line`, `--text`, `--muted`, `--accent`, `--r`, `--s1` to `--s5`), never new colours, fonts or shadows, so both themes keep working and stay readable.
- Pick the layout that fits the task. Do not turn everything into equal cards, and do not nest an island in an island.
- Sentence case. No all-caps labels, no label above a heading, no emoji as icons. Use simple inline SVG with `currentColor` where an icon helps.
- Design for a 390px phone first: no sideways scrolling, touch targets of at least 44px.
- Do not use the Leart name or logo unless the requirements ask for it.
