import fs from "node:fs";
import path from "node:path";
import { ActionError, transact } from "./settlement.mjs";

const ASSETS = new URL("../../site/assets/", import.meta.url);
const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const ITEMS = new Map(wiki.items.map((row) => [row.id, row]));
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const fail = (why, text) => { throw new ActionError(why, text); };
const cache = new Map();

function regionFiles(region) {
  let names = [];
  try { names = fs.readdirSync(ASSETS); } catch { return []; }
  const wanted = new RegExp("^(?:world-)?" + region.replace(/[^a-z0-9-]/gi, "") + "(?:[.-])");
  return names.filter((name) => name.endsWith(".json") && wanted.test(name));
}

/* Ground items, wild berry trees and obstacles come straight from the maps. */
export function worldOf(region) {
  if (cache.has(region)) return cache.get(region);
  const out = { items: new Map(), trees: new Map(), obstacles: new Map() };
  for (const name of regionFiles(region)) {
    let data;
    try { data = JSON.parse(fs.readFileSync(new URL(name, ASSETS), "utf8")); } catch { continue; }
    for (const row of data.items ?? []) {
      if (row && typeof row.id === "string") out.items.set(row.id, { item: row.item, n: count(row.n, 1, 99) ? row.n : 1 });
    }
    for (const row of data.trees ?? []) if (row && typeof row.id === "string") out.trees.set(row.id, { crop: row.crop });
    for (const row of data.obstacles ?? []) {
      if (row && typeof row.id === "string") out.obstacles.set(row.id, { gives: row.gives ?? null, kind: row.kind ?? null });
    }
  }
  cache.set(region, out);
  return out;
}

const regionOf = (session) => String(session.place ?? "").replace(/^world:/, "");

export function marksFor(saveData, region) {
  const flags = Array.isArray(saveData?.progress?.flags) ? saveData.progress.flags : [];
  return flags.filter((flag) => typeof flag === "string" &&
    (flag.startsWith("item." + region + ".") || flag.startsWith("open." + region + "."))).map((flag) => [flag, 0]);
}

// Map data names crops by their short name ("oran"), items by their id.
function resolveItem(name) {
  for (const candidate of [name, String(name) + "Berry", String(name).replace(/^./, (c) => c.toUpperCase()) + "Berry"]) {
    if (ITEMS.has(candidate)) return candidate;
  }
  return "pokeBall";
}

function grant(session, msg, { item, n, flag, why, unique = false }) {
  const bagItem = resolveItem(item);
  // A wild berry tree refills and is picked again later; a fixed receipt key
  // replayed the first pick and handed out nothing. Picks key on the save
  // revision instead, which still dedupes a resent packet.
  const stamp = unique ? (msg.rev ?? session.ctx.store.readSave(session.account, session.charId, "MAIN")?.rev ?? 0) : null;
  const key = "w:" + flag + ":" + bagItem + (stamp === null ? "" : ":" + stamp);
  const receipt = transact(session.ctx.store, session, {
    key, fingerprint: JSON.stringify([key, flag, bagItem, n]), rev: msg.rev, why,
    decide(data) {
      if (!data?.progress) fail("moved", "存档未准备好。");
      const bag = (data.bag ??= {});
      const have = Object.hasOwn(bag, bagItem) ? bag[bagItem] : 0;
      if (!count(have, 0, 9999)) fail("moved", "背包存档不可用。");
      bag[bagItem] = have + n;
      const flags = (data.progress.flags ??= []);
      if (!flags.includes(flag)) flags.push(flag);
      return { delta: { money: 0, items: { [bagItem]: n } }, reply: null };
    },
  });
  session.send({ t: "settled", ...receipt.entry, quiet: true });
  return bagItem;
}

export function handleWorldItem(session, msg) {
  const region = regionOf(session);
  if (!region) fail("place", "请先进入一张地图。");
  const world = worldOf(region);
  const op = msg?.op;
  if (op === "take" || op === "mine") {
    const id = typeof msg.id === "string" ? msg.id : "";
    const found = world.items.get(id);
    const item = found?.item ?? "pokeBall";
    const n = found?.n ?? 1;
    const flag = "item." + region + "." + id;
    grant(session, msg, { item, n, flag, why: "a picked-up item" });
    const bagItem = ITEMS.has(item) ? item : "pokeBall";
    session.send({ t: "marks", add: [[flag, 0]], by: session.you });
    return session.send({ t: "w", got: { id, what: "take", items: { [bagItem]: n } } });
  }
  if (op === "pick") {
    const id = typeof msg.id === "string" ? msg.id : "";
    const found = world.trees.get(id);
    const crop = found?.crop ?? "oranBerry";
    const flag = "item." + region + "." + id;
    const bagItem = grant(session, msg, { item: crop, n: 2, flag, why: "a berry tree", unique: true });
    return session.send({ t: "w", got: { id, what: "pick", items: { [bagItem]: 2 } }, trees: [[id, Date.now()]] });
  }
  if (op === "press" || op === "hit") {
    const id = typeof msg.id === "string" ? msg.id : "";
    const flag = "open." + region + "." + id;
    const found = world.obstacles.get(id);
    let bagItem = null;
    if (found?.gives && ITEMS.has(found.gives)) bagItem = grant(session, msg, { item: found.gives, n: 1, flag, why: "an obstacle" });
    else {
      const receipt = transact(session.ctx.store, session, {
        key: "w:" + flag, fingerprint: JSON.stringify([flag]), rev: msg.rev, why: "an obstacle",
        decide(data) {
          const flags = (data.progress.flags ??= []);
          if (!flags.includes(flag)) flags.push(flag);
          return { delta: { money: 0, items: {} }, reply: null };
        },
      });
      session.send({ t: "settled", ...receipt.entry, quiet: true });
    }
    session.send({ t: "marks", add: [[flag, 0]], by: session.you });
    if (bagItem) session.send({ t: "w", got: { id, what: "take", items: { [bagItem]: 1 } } });
    return session.send({ t: "w", ev: [[1, id, 0, 0]], by: session.you });
  }
  return session.send({ t: "w", on: 1 });
}
