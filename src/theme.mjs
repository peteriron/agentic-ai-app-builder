// The house style: one tested stylesheet, copied by code so no agent spends tokens on writing it.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, readText } from './util.mjs';

const source = (theme, file) => {
  if (!/^[a-z0-9-]+$/.test(theme)) throw new Error(`Invalid theme name "${theme}"`);
  const text = readText(path.join(ROOT, 'themes', theme, file));
  if (!text) throw new Error(`themes/${theme}/${file} is missing`);
  return text;
};
const USE = {
  plan: 'The files are already in `design/`. The walking skeleton serves both and uses the page shell; every screen uses the components. Name this in the architecture. Do not plan a story for styling alone, except when the request is a restyle.',
  prototype: 'In `<head>`, write exactly `<style id="theme"></style>` and then `<script id="theme-script"></script>`, both empty. The factory fills them after you finish. Put your own CSS in a second `<style>` after them.',
  build: 'The files are in `design/` in the app. Serve both as they are, link `theme.css` before any other stylesheet, and load `theme.js` in `<head>` without `defer`. Do not edit, copy or read them in full: the guide above is enough. With a content security policy, allow `img-src \'self\' data:`. `theme.js` keeps one localStorage item, `theme`, after someone uses the switch; mention it in the privacy notice if there is one.',
};

/** Prompt section for agents that plan or build screens. Empty for products without a theme. */
export function themeSection(theme, use) {
  return { title: 'House style', body: theme ? `${source(theme, 'GUIDE.md').trim()}\n\nUsing it here: ${USE[use]}` : '', required: Boolean(theme) };
}

export function installTheme(app, theme) {
  if (!theme) return;
  fs.mkdirSync(path.join(app, 'design'), { recursive: true });
  for (const f of ['theme.css', 'theme.js']) fs.writeFileSync(path.join(app, 'design', f), source(theme, f));
}

/** Fill the theme tags of a prototype, or empty them again so an agent does not have to read them. */
export function fillPrototype(file, theme, fill = true) {
  const html = readText(file);
  if (!theme || !html) return;
  const css = fill ? `\n${source(theme, 'theme.css')}` : ''; const js = fill ? `\n${source(theme, 'theme.js')}` : '';
  const style = `<style id="theme">${css}</style>`; const script = `<script id="theme-script">${js}</script>`;
  let out = html.replace(/<script id="theme-script">[\s\S]*?<\/script>\s*/g, '').replace(/<style id="theme">[\s\S]*?<\/style>\s*/g, '');
  const tags = `${style}\n${script}\n`;
  // Before the prototype's own styles, so those can build on the theme.
  const at = out.search(/<style|<link|<\/head>|<body/i);
  out = at < 0 ? tags + out : out.slice(0, at) + tags + out.slice(at);
  fs.writeFileSync(file, out);
}
