import fs from "node:fs";

const directory = new URL("../../site/assets/", import.meta.url);
const files = fs.readdirSync(directory);
const cache = new Map();
const read = (name) => JSON.parse(fs.readFileSync(new URL(name, directory), "utf8"));
const cachedDigest = /^[A-Za-z0-9_-]{8}\.json$/;
const hasPatch = (name) => {
  const patch = read(name);
  return [patch.s, patch.f].some((rows) => Array.isArray(rows) && rows.some((row) => {
    const key = Array.isArray(row) ? row[0] : row;
    return typeof key === "string" && (key === "discoveries" || key.startsWith("discoveries."));
  }));
};

// Discoveries come from the shipped map, not from wiki labels or client-reported IDs.
// If a future build introduces ambiguous bases or overrides, don't guess a location.
function load(region) {
  if (!/^[a-z0-9-]+$/.test(region)) return new Map();
  if (files.filter((name) => name.startsWith("world-" + region + ".spec-") && name.endsWith(".json")).some(hasPatch)) return new Map();
  const prefix = region + "-";
  const bases = files.filter((name) => name.startsWith(prefix) && cachedDigest.test(name.slice(prefix.length)))
    .map(read).filter((map) => Array.isArray(map.discoveries) && Number.isFinite(map.size));
  if (bases.length !== 1) return new Map();
  const result = new Map();
  const duplicates = new Set();
  for (const row of bases[0].discoveries) {
    if (!row || typeof row.id !== "string" || !/^[a-z0-9-]{1,100}$/.test(row.id) ||
        !Array.isArray(row.at) || row.at.length !== 2 || !row.at.every(Number.isFinite) ||
        !Number.isFinite(row.r) || row.r <= 0 || row.r > 100) continue;
    if (result.has(row.id)) duplicates.add(row.id);
    result.set(row.id, Object.freeze({ place: "world:" + region, x: row.at[0], z: row.at[1], radius: row.r }));
  }
  for (const id of duplicates) result.delete(id);
  return result;
}

export function landmarkAt(region, id) {
  if (!cache.has(region)) cache.set(region, load(region));
  return cache.get(region).get(id);
}
