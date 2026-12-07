import fs from "node:fs";
import path from "node:path";

const dex = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8")).species;
const spawnSpecies = new Set(dex.filter((mon) => mon.spawns?.length > 0).map((mon) => mon.n));
const MAX_BYTES = 128 * 1024;
const DAY = 86400000;
const time = (value) => typeof value === "number" ? value :
  typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const plain = (value, limit) => typeof value === "string" && value.trim().length > 0 && value.length <= limit &&
  !/[\u0000-\u001F\u007F]/.test(value);
const allowedFields = new Set(["id", "title", "text", "kind", "species", "mult", "starts", "ends"]);

export function validateOutbreakCalendar(source) {
  if (!Array.isArray(source) || source.length > 100) throw new Error("events.json must be an array of at most 100 outbreaks");
  const ids = new Set();
  const events = source.map((item, index) => {
    const bad = (field) => { throw new Error("outbreak entry " + (index + 1) + ": invalid " + field); };
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some((key) => !allowedFields.has(key))) bad("entry");
    if (typeof item.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) || ids.has(item.id)) bad("id");
    ids.add(item.id);
    if (item.kind !== "outbreak") bad("kind");
    if (!spawnSpecies.has(item.species)) bad("species without a wild habitat");
    if (!Number.isFinite(item.mult) || item.mult <= 1 || item.mult > 5) bad("mult");
    if (!plain(item.title, 100) || (item.text !== undefined && !plain(item.text, 300))) bad("title or text");
    const starts = time(item.starts), ends = time(item.ends);
    if (!Number.isSafeInteger(starts) || !Number.isSafeInteger(ends) || starts < 0 || ends > 8640000000000000 ||
        ends <= starts || ends - starts > 14 * DAY) bad("time window");
    return {
      id: item.id, kind: "outbreak", species: item.species, mult: item.mult,
      title: item.title.trim(), ...(item.text === undefined ? {} : { text: item.text.trim() }), starts, ends,
    };
  }).sort((a, b) => a.starts - b.starts || a.id.localeCompare(b.id));
  const latest = new Map();
  for (const event of events) {
    if (event.starts < (latest.get(event.species) ?? 0)) throw new Error("overlapping outbreaks for species " + event.species);
    latest.set(event.species, event.ends);
  }
  return events;
}

export function readOutbreakCalendar(dir) {
  const file = path.join(dir, "events.json");
  let stat;
  try { stat = fs.statSync(file); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("events.json must be a file of at most 128 KiB");
  const bytes = fs.readFileSync(file);
  if (bytes.length > MAX_BYTES) throw new Error("events.json exceeds 128 KiB");
  return validateOutbreakCalendar(JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")));
}
