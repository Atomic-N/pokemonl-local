import fs from "node:fs";

/*
 * The client bundles every quest definition with its real stage ids inside
 * site/assets/wallstyles-*.js. The wiki only carries prose, so the stage list
 * is read from that bundle once at start-up.
 */
const ASSETS = new URL("../../site/assets/", import.meta.url);

function bundleFile() {
  const names = fs.readdirSync(ASSETS).filter((name) => /^wallstyles-.*\.js$/.test(name));
  if (!names.length) return null;
  names.sort((a, b) => fs.statSync(new URL(b, ASSETS)).size - fs.statSync(new URL(a, ASSETS)).size);
  return new URL(names[0], ASSETS);
}

function stepsAfter(text, start) {
  // start points at the '[' of steps:[ ... ]; match its bracket and read ids.
  let depth = 0, end = start;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "[") depth++;
    else if (c === "]") { depth--; if (depth === 0) { end = i; break; } }
  }
  // Only top-level step objects carry a goal; clues, options and endings do
  // not, so their ids must not become stages.
  const body = text.slice(start, end + 1);
  const out = [];
  let level = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "[") level++;
    else if (c === "]") level--;
    else if (c === "{" && level === 1) {
      let inner = 0, end2 = i;
      for (let j = i; j < body.length; j++) {
        if (body[j] === "{") inner++;
        else if (body[j] === "}") { inner--; if (inner === 0) { end2 = j; break; } }
      }
      const slice = body.slice(i, end2 + 1);
      if (/\bgoal\s*:/.test(slice)) {
        const id = /\bid\s*:\s*[\`'"]([^\`'"]{1,40})[\`'"]/.exec(slice);
        if (id) out.push(id[1]);
      }
      i = end2;
    }
  }
  return out;
}

const KNOWN = (() => {
  try {
    const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
    return new Set((wiki.quests ?? []).map((row) => row.id));
  } catch { return new Set(); }
})();

export function loadQuestSteps() {
  const map = new Map();
  const file = bundleFile();
  if (!file) return map;
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return map; }
  const re = /steps:\s*\[/g;
  let m;
  while ((m = re.exec(text))) {
    const at = m.index + m[0].length - 1;
    const before = text.slice(Math.max(0, m.index - 6000), m.index);
    const ids = [...before.matchAll(/id:\s*[\`'"]([a-z0-9][a-z0-9-]{2,40})[\`'"]/g)].map((row) => row[1]);
    const owner = [...ids].reverse().find((id) => KNOWN.has(id)) ?? (ids.length ? ids[ids.length - 1] : null);
    if (!owner || map.has(owner)) continue;
    const steps = stepsAfter(text, at);
    if (steps.length) map.set(owner, steps);
  }
  return map;
}
