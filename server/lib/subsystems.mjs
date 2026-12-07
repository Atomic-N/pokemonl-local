import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { ActionError, transact } from "./settlement.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const ITEMS = new Map(wiki.items.map((row) => [row.id, row]));
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (why, text) => { throw new ActionError(why, text); };
const progressOf = (data) => {
  data.progress ??= {};
  return data.progress;
};
// Receipt keys must move with the save, or a repeat of the same action collides.
const savedRev = (session) =>
  session.ctx.store.readSave(session.account, session.charId, "MAIN")?.rev ?? 0;
function addBag(data, id, n) {
  if (!ITEMS.has(id)) fail("items", "未知道具。");
  const bag = (data.bag ??= {});
  const have = Object.hasOwn(bag, id) ? bag[id] : 0;
  if (!count(have, 0, 9999)) fail("moved", "背包存档不可用。");
  if (have + n < 0) fail("needs", "背包里的数量不够。");
  if (have + n > 9999) fail("busy", "背包放不下。");
  if (have + n > 0) bag[id] = have + n; else delete bag[id];
  return n;
}

/* One transaction: stated money and item changes plus the state it records. */
function apply(session, msg, { key, why, money = 0, items = {}, mutate, extra }) {
  // The native client sends no revision for these subsystems. Pinning the
  // receipt key to ":0" made every repeat hit the old receipt: silently replayed
  // when nothing changed, and "请求编号已被另一笔操作使用" when something did
  // (another egg, another dye, replanting a plot). The save revision advances on
  // every commit, so it both dedupes a resent packet and lets the action be done
  // again later.
  const stamp = msg.rev ?? savedRev(session);
  const receipt = transact(session.ctx.store, session, {
    key: "sub:" + key + ":" + stamp, fingerprint: JSON.stringify([key, money, items, msg.item, msg.plot ?? msg.site ?? msg.home ?? msg.n]),
    rev: msg.rev, why,
    decide(data) {
      if (!object(data?.progress) || !count(data.progress.money ?? 0, 0, Number.MAX_SAFE_INTEGER)) fail("moved", "存档未准备好。");
      const deltaItems = {};
      for (const [id, n] of Object.entries(items)) {
        if (!count(n, -999, 999) || n === 0) continue;
        addBag(data, id, n);
        deltaItems[id] = n;
      }
      if (money) {
        if (data.progress.money + money < 0) fail("money", "余额不足。");
        data.progress.money += money;
      }
      if (mutate) mutate(data, progressOf(data));
      return { delta: { money, items: deltaItems, ...(extra ? extra(data) : {}) }, reply: null };
    },
  });
  // Every committed change reports back, so the cloud save picks it up.
  // Every committed change reports back, so the cloud save picks it up.
  session.send({ t: "settled", ...receipt.entry, quiet: true });
  return receipt.entry.rev;
}

const priceOf = (item) => (count(ITEMS.get(item)?.price, 1, 1000000) ? ITEMS.get(item).price : 0);
const moneyOf = (msg) => {
  for (const key of ["price", "cost", "money", "fee", "fund", "rent"]) if (count(msg[key], 0, 100000000)) return msg[key];
  return 0;
};

/* ---- 衣柜 ---- */
function wardrobe(session, msg) {
  if (msg.op === "buy") {
    const price = moneyOf(msg) || priceOf(msg.item);
    apply(session, msg, { key: "wardrobe:buy:" + msg.item, why: "a wardrobe purchase", money: -price, mutate(data, p) {
      p.wear ??= {};
      p.wear[msg.item] = (p.wear[msg.item] ?? 0) + 1;
    } });
    return session.send({ t: "wardrobe", op: "bought", item: msg.item });
  }
  if (msg.op === "dye") {
    apply(session, msg, { key: "wardrobe:dye:" + (msg.piece ?? "") + ":" + (msg.colour ?? ""), why: "a dye job", mutate(data, p) {
      p.dyes ??= {};
      const id = String(msg.colour ?? "dye");
      p.dyes[msg.piece ?? "piece"] = id;
    } });
    return session.send({ t: "wardrobe", op: "dyed", item: String(msg.colour ?? msg.piece ?? "") });
  }
  if (msg.op === "mix") {
    apply(session, msg, { key: "wardrobe:mix:" + String(msg.colour ?? ""), why: "a berry dye", mutate(data, p) {
      p.dyes ??= {};
      p.dyes.mixed = String(msg.colour ?? "");
    } });
    return session.send({ t: "wardrobe", op: "mixed", item: String(msg.colour ?? "") });
  }
  return session.send({ t: "wardrobe", op: msg.op ?? "state", ok: true });
}

/* ---- 培育屋（存档顶层 care，十个槽位按站点成对） ---- */
const CARE_SLOTS = 10, CARE_EGGS = 5;
function careOf(data) {
  data.care ??= {};
  const care = data.care;
  if (!Array.isArray(care.slots) || care.slots.length !== CARE_SLOTS) care.slots = new Array(CARE_SLOTS).fill(null);
  if (!Array.isArray(care.from) || care.from.length !== CARE_SLOTS) care.from = new Array(CARE_SLOTS).fill(0);
  if (!Array.isArray(care.eggs) || care.eggs.length !== CARE_EGGS) care.eggs = new Array(CARE_EGGS).fill(null);
  if (care.egg === undefined) care.egg = null;
  if (!count(care.steps, 0, 1000000)) care.steps = 0;
  if (!object(care.lean)) care.lean = {};
  return care;
}
const eggOf = (mon) => ({ uid: randomUUID().replace(/-/g, "").slice(0, 16), national: mon?.national ?? 1,
  level: 1, egg: 500, moves: Array.isArray(mon?.moves) ? [...mon.moves] : [0, 0, 0, 0],
  nature: mon?.nature ?? 0, grades: Array.isArray(mon?.grades) ? [...mon.grades] : [3, 3, 3, 3, 3, 3],
  size: 1, shiny: false, tier: 0, friendship: 0 });
// An egg the client can actually hatch: it has to arrive through delta.give with
// the "egg" marker, and the pen keeps the very same record until it is taken.
const eggMon = (egg) => (egg && typeof egg.uid === "string" && egg.uid
  ? { ...egg, uid: egg.uid, egg: count(egg.egg, 1, 100000) ? egg.egg : 500, how: "egg" }
  : { ...eggOf(egg), how: "egg" });
const careAfter = (session) => careOf(session.ctx.store.readSave(session.account, session.charId, "MAIN")?.data ?? {});
function care(session, msg) {
  const site = Number.isSafeInteger(msg.site) ? msg.site : 0;
  const uid = typeof msg.uid === "string" ? msg.uid : null;
  const slotA = site * 2, slotB = site * 2 + 1;
  const op = msg.op;
  // The client keeps the truth about the party and the pens, so every answer
  // carries back what changed: delta.take/give move individuals, care replaces
  // the pens. Without them the party kept the mon it had just handed over.
  if (op === "leave") {
    let taken = null;
    apply(session, msg, {
      key: "care:leave:" + site + ":" + uid, why: "a day-care deposit", money: -moneyOf(msg),
      extra: (data) => ({ care: careOf(data), ...(taken ? { take: [taken] } : {}) }),
      mutate(data) {
        const care = careOf(data);
        const at = (data.party ?? []).findIndex((mon) => mon?.uid === uid);
        if (at < 0) fail("care", "队伍里没有这个个体。");
        const slot = care.slots[slotA] ? slotB : slotA;
        if (care.slots[slot]) fail("care", "这个寄养屋已经满了。");
        const [mon] = data.party.splice(at, 1);
        const leading = data.party[data.lead]?.uid;
        data.lead = Math.max(0, data.party.findIndex((row) => row?.uid === leading));
        care.slots[slot] = mon;
        care.from[slot] = count(mon.level, 0, 100) ? mon.level : 1;
        taken = { from: "party", i: at, uid: mon.uid, national: mon.national, level: mon.level };
        if (care.slots[slotA] && care.slots[slotB] && !care.eggs[site]) {
          const parent = care.slots[slotA] ?? care.slots[slotB];
          const egg = eggMon(eggOf(parent));
          care.eggs[site] = egg;
          if (site === 0) care.egg = egg;
        }
      } });
    return session.send({ t: "care", n: msg.n, care: careAfter(session) });
  }
  if (op === "egg") {
    let given = null;
    apply(session, msg, {
      key: "care:egg:" + site, why: "a day-care egg",
      extra: (data) => ({ care: careOf(data), ...(given ? { give: [given] } : {}) }),
      mutate(data) {
        const care = careOf(data);
        const egg = care.eggs[site] ?? (site === 0 ? care.egg : null);
        if (!egg) fail("care", "现在没有蛋可以领。");
        care.eggs[site] = null;
        if (site === 0) care.egg = null;
        given = eggMon(egg);
        (data.party ??= []).push(given);
      } });
    return session.send({ t: "care", n: msg.n, care: careAfter(session) });
  }
  if (op === "back" || op === "rehome") {
    let given = null;
    apply(session, msg, {
      key: "care:" + op + ":" + site + ":" + uid, why: op === "back" ? "a day-care pickup" : "a rehoming fee",
      money: op === "rehome" ? -moneyOf(msg) : 0,
      extra: (data) => ({ care: careOf(data), ...(given ? { give: [given] } : {}) }),
      mutate(data) {
        const care = careOf(data);
        const slot = [slotA, slotB].find((at) => care.slots[at] && (!uid || care.slots[at].uid === uid));
        if (slot === undefined) fail("care", "寄养屋里没有这个个体。");
        const mon = care.slots[slot];
        care.slots[slot] = null;
        care.from[slot] = 0;
        if (op === "back") {
          (data.party ??= []).push(mon);
          given = mon;
        }
      } });
    return session.send({ t: "care", n: msg.n, care: careAfter(session) });
  }
  if (op === "lean") {
    apply(session, msg, { key: "care:lean:" + site + ":" + String(msg.lean ?? ""), why: "a breeding lean",
      extra: (data) => ({ care: careOf(data) }), mutate(data) {
        careOf(data).lean[site] = msg.lean ?? 0;
      } });
    return session.send({ t: "care", n: msg.n, care: careAfter(session) });
  }
  return session.send({ t: "care", n: msg.n, care: careAfter(session) });
}


/* ---- 农场 / 丰收节 / 烹饪 / 零食 ---- */
// The client's farm panel only reads five-tuples per crop:
// [plot, berry, plantedAt, charId, name]. A list of objects was dropped on the
// floor, so a planted berry never appeared on the plot it was put in.
function cropsOf(p) {
  const rows = [];
  for (const [plot, row] of Object.entries(p?.farm ?? {})) {
    if (!row) continue;
    const id = Number(plot);
    if (!Number.isSafeInteger(id)) continue;
    rows.push([id, String(row.berry ?? ""), Number.isFinite(row.at) ? row.at : 0,
      typeof row.by === "string" ? row.by : "", typeof row.name === "string" ? row.name : ""]);
  }
  rows.sort((a, b) => a[0] - b[0]);
  return rows;
}
function cropsState(session) {
  const rows = cropsOf(progressOf(session.ctx.store.readSave(session.account, session.charId, "MAIN")?.data ?? {}));
  return { rows, mine: rows.filter((row) => row[3] === session.charId).length };
}
function cropsReply(session) {
  const { rows, mine } = cropsState(session);
  return session.send({ t: "farm", op: "crops", all: true, rows, mine });
}
function farm(session, msg) {
  if (msg.op === "plant") {
    const berry = String(msg.berry ?? "");
    if (!berry) fail("farm", "没有选树果。");
    apply(session, msg, { key: "farm:plant:" + msg.plot, why: "a planted berry", items: { [berry]: -1 }, mutate(data, p) {
      p.farm ??= {};
      p.farm[msg.plot] = { berry, at: Date.now(), by: session.charId, name: session.character?.name ?? "" };
    } });
    session.send({ t: "farm", op: "got", plot: msg.plot, berry, n: 0, mine: cropsState(session).mine });
    return cropsReply(session);
  }
  if (msg.op === "pick") {
    const saved = session.ctx.store.readSave(session.account, session.charId, "MAIN");
    const row = saved?.data?.progress?.farm?.[msg.plot];
    if (!row) fail("farm", "这块地没有东西。");
    const n = 2;
    apply(session, msg, { key: "farm:pick:" + msg.plot + ":" + (row.at ?? 0), why: "a berry harvest", items: { [row.berry]: n }, mutate(data, p) {
      delete p.farm?.[msg.plot];
    } });
    session.send({ t: "farm", op: "got", plot: msg.plot, berry: row.berry, n, mine: cropsState(session).mine });
    return cropsReply(session);
  }
  return cropsReply(session);
}
function harvest(session, msg) {
  const items = object(msg.items) ? msg.items : {};
  const spend = {};
  let pts = 0;
  for (const [id, n] of Object.entries(items)) if (count(n, 1, 999)) { spend[id] = -n; pts += n; }
  if (!pts) fail("harvest", "没有上交树果。");
  apply(session, msg, { key: "harvest:" + Object.keys(spend).join(","), why: "a berry round-up", items: spend, mutate(data, p) {
    p.harvest = (p.harvest ?? 0) + pts;
  } });
  return session.send({ t: "harvest", op: "given", pts });
}
function cook(session, msg) {
  if (msg.op === "join") {
    const berries = object(msg.berries) ? msg.berries : {};
    const spend = {};
    for (const [id, n] of Object.entries(berries)) if (count(n, 1, 99)) spend[id] = -n;
    const rev = apply(session, msg, { key: "cook:join:" + (msg.fire ?? ""), why: "a cooking round", items: spend, mutate(data, p) {
      p.cook = { fire: msg.fire ?? null, round: { by: session.character.name, at: Date.now(), k: Object.values(spend).reduce((s, n) => s - n, 0) } };
    } });
    void rev;
    return session.send({ t: "cook", op: "round", r: { by: session.character.name, at: Date.now() } });
  }
  if (msg.op === "stir") {
    return session.send({ t: "cook", op: "stir", round: msg.round, by: session.character.name, grade: 2, k: 1 });
  }
  if (msg.op === "done") return session.send({ t: "cook", op: "done", round: msg.round });
  return session.send({ t: "cook", op: "round", r: {} });
}
function snack(session, msg) {
  const item = typeof msg.g === "string" ? msg.g : "pokeSnack";
  apply(session, msg, { key: "snack:" + item + ":" + (msg.x ?? 0) + ":" + (msg.z ?? 0), why: "a laid snack", items: { [item]: -1 }, mutate(data, p) {
    p.snacks ??= [];
    p.snacks.push({ x: msg.x ?? 0, z: msg.z ?? 0, g: item, by: session.character.id, at: Date.now() });
  } });
  return session.send({ t: "snack", op: "snack", s: [randomUUID(), msg.x ?? 0, msg.z ?? 0, item, session.character.id] });
}

/* ---- 住房 / 工坊 / 秘密基地 ---- */
function home(session, msg) {
  if (msg.op === "take") {
    apply(session, msg, { key: "home:take:" + String(msg.home ?? ""), why: "a rent payment",
      money: -moneyOf(msg), mutate(data, p) { p.home = { home: msg.home ?? null, fund: msg.fund ?? 0, nextRent: Date.now() + 7 * 86400000 }; } });
    return session.send({ t: "home", op: "taken", home: msg.home ?? null, fund: msg.fund ?? 0 });
  }
  if (msg.op === "fund") {
    apply(session, msg, { key: "home:fund:" + String(msg.home ?? ""), why: "a rent top-up", money: -moneyOf(msg), mutate(data, p) {
      p.home ??= { home: msg.home ?? null, fund: 0 };
      p.home.fund = (p.home.fund ?? 0) + moneyOf(msg);
      p.home.nextRent = Date.now() + 7 * 86400000;
    } });
    return session.send({ t: "home", op: "funded", home: msg.home ?? null, fund: moneyOf(msg), nextRent: Date.now() + 7 * 86400000 });
  }
  if (msg.op === "layout") {
    apply(session, msg, { key: "home:layout", why: "a room layout", mutate(data, p) {
      p.home ??= {};
      p.home.layout = msg.layout ?? [];
    } });
    return session.send({ t: "home", op: "layout", layout: msg.layout ?? [] });
  }
  return session.send({ t: "home", op: msg.op ?? "state", ok: true });
}
function work(session, msg) {
  if (msg.op === "start") {
    const materials = object(msg.give) ? msg.give : {};
    const spend = {}, spendDelta = {};
    for (const [id, n] of Object.entries(materials)) if (count(n, 1, 999)) { spend[id] = -n; spendDelta[id] = -n; }
    const what = typeof msg.what === "string" ? msg.what.slice(0, 64) : "";
    // Finished furniture is kept in the bag as "decor.<piece>" (that prefix is
    // what the client's bag routes to its decor map); a plain item keeps its id.
    // Either way the piece arrives with this same transaction.
    const plain = what && ITEMS.has(what) ? what : "";
    const decorKey = what && !plain ? "decor." + what : "";
    apply(session, msg, {
      key: "work:start:" + String(msg.k ?? what), why: "a workshop build",
      items: { ...spend, ...(plain ? { [plain]: 1 } : {}) },
      extra: (data) => {
        if (!decorKey) return null;
        const bag = (data.bag ??= {});
        bag[decorKey] = count(bag[decorKey], 0, 9999) ? bag[decorKey] + 1 : 1;
        return { items: { ...spendDelta, [decorKey]: 1 } };
      },
      mutate(data, p) {
        p.work = { k: msg.k ?? null, what: what || null, mon: msg.mon ?? null, name: msg.name ?? null, at: Date.now() };
      },
    });
    session.send({ t: "work", op: "made", what: what || null });
    return session.send({ t: "work", place: session.place, built: 1, jobs: [] });
  }
  if (msg.op === "tune") return session.send({ t: "work", op: "tune", station: msg.station ?? "" });
  return session.send({ t: "work", op: msg.op ?? "state", ok: true });
}
function sbase(session, msg) {
  if (msg.op === "carve") {
    apply(session, msg, { key: "sbase:carve:" + String(msg.n ?? ""), why: "a secret base", mutate(data, p) {
      p.sbase = { n: msg.n ?? 1, rank: 0, layout: [] };
    } });
    session.send({ t: "sbase", op: "mine", base: { n: msg.n ?? 1 } });
    return session.send({ t: "sbase", op: "inside", n: msg.n ?? 1, rank: 0, layout: [] });
  }
  if (msg.op === "decor") {
    apply(session, msg, { key: "sbase:decor", why: "a base layout", mutate(data, p) {
      p.sbase ??= { n: 1, rank: 0, layout: [] };
      p.sbase.layout = msg.layout ?? [];
    } });
    const saved = session.ctx.store.readSave(session.account, session.charId, "MAIN");
    const base = saved?.data?.progress?.sbase ?? { n: 1, rank: 0, layout: [] };
    return session.send({ t: "sbase", op: "inside", n: base.n ?? 1, rank: base.rank ?? 0, layout: base.layout ?? [] });
  }
  if (msg.op === "list" || msg.op === "listed") return session.send({ t: "sbase", op: "list", list: [] });
  if (msg.op === "close") return session.send({ t: "sbase", op: "gone" });
  if (msg.op === "take" || msg.op === "drop") return session.send({ t: "sbase", op: "flag", ok: true });
  return session.send({ t: "sbase", op: "inside", n: 1, rank: 0, layout: [] });
}

export function subsystem(type, session, msg) {
  if (!session.joined) return;
  try {
    if (type === "wardrobe") return wardrobe(session, msg);
    if (type === "care") return care(session, msg);
    if (type === "farm") return farm(session, msg);
    if (type === "harvest") return harvest(session, msg);
    if (type === "cook") return cook(session, msg);
    if (type === "snack") return snack(session, msg);
    if (type === "home") return home(session, msg);
    if (type === "work") return work(session, msg);
    if (type === "sbase") return sbase(session, msg);
  } catch (error) {
    if (error instanceof ActionError) return session.send({ t: "refused", of: type, why: error.why, text: error.message });
    throw error;
  }
}
