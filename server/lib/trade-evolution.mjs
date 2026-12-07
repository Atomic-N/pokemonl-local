import fs from "node:fs";

// The Pokédex rows carry the original evolution notes: "Trade" or
// "Trade holding <item>". Only the plain kind is supported, because the
// trade lot refuses to carry held items.
const dex = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8")).species;
const rows = new Map(dex.map((mon) => [mon.n, mon]));
const plain = new Map();
const holding = new Map();
const itemByName = new Map(JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8")).items
  .map((item) => [String(item.name).toLowerCase(), item.id]));
for (const mon of dex) {
  for (const evo of mon.evos ?? []) {
    if (typeof evo?.how !== "string" || !Number.isSafeInteger(evo.n)) continue;
    const note = evo.how.toLowerCase();
    if (note === "trade") plain.set(mon.n, evo.n);
    else if (/^trade holding\s+/.test(note)) {
      // "Trade holding King's Rock" names the item by its display name.
      const item = itemByName.get(evo.how.replace(/^trade holding\s+/i, "").trim().toLowerCase());
      if (!item) continue;
      if (!holding.has(mon.n)) holding.set(mon.n, new Map());
      holding.get(mon.n).set(item, evo.n);
    }
  }
}

export const tradeHoldsItem = (national) => holding.has(national);
// The held item is spent by the evolution, as in the original games.
export const tradeHoldingEvolution = (national, item) => holding.get(national)?.get(item) ?? null;
export const evolvedByTrade = (national) => plain.has(national) ? plain.get(national) : null;
export const knownSpecies = (national) => rows.has(national);
