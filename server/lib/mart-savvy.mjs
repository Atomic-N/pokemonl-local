import { _s as marketClock } from "../../site/assets/names-zzNKPH-T.js";
import { ActionError, transact } from "./settlement.mjs";

// The authored learn() shows discount notes only on their active weekday;
// bulk, rotating-group and stamp notes are visible even without a purchase.
const definitions = new Map([
  ["viridian-poke-mart", { storage: "viridianSavvy", weekdays: [3], deal: "deal.ball-morning", basic: ["bulk.premier", "stamps"], gift: { premierBall: 3 } }],
  ["saffron-poke-mart", { storage: "saffronSavvy", weekdays: [1, 2, 3, 4, 5], deal: "deal.commuter", basic: ["rot.silph-seconds"], gift: { ether: 2 } }],
  ["vermilion-poke-mart", { storage: "vermilionSavvy", weekdays: [6], deal: "deal.shore-leave", basic: ["bulk.premier", "rot.imports"], gift: { heartScale: 3 } }],
].map(([id, def]) => {
  const flag = (suffix) => "market." + id + "." + suffix;
  return [id, { ...def, deal: flag(def.deal), basic: def.basic.map(flag), facts: [def.deal, ...def.basic].map(flag), claim: flag("savvy") }];
}));
const managed = new Set([...definitions.values()].flatMap(({ facts, claim }) => [...facts, claim]));
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const safeCount = (n) => Number.isSafeInteger(n) && n >= 0;

export function projectMarketSavvy(data, authority) {
  const flags = data?.progress?.flags;
  const hasState = [...definitions.values()].some(({ storage }) => authority?.[storage]);
  if (flags === undefined && !hasState) return true;
  if (!object(data?.progress) || (flags !== undefined && !Array.isArray(flags))) return false;
  data.progress.flags = (flags ?? []).filter((f) => !managed.has(f));
  for (const { storage, facts, claim } of definitions.values()) {
    const state = authority?.[storage];
    for (const f of facts) if (state?.facts?.includes(f)) data.progress.flags.push(f);
    if (state?.claimed === true) data.progress.flags.push(claim);
  }
  return true;
}

export function visitSavvy(session, msg, shop) {
  const def = definitions.get(shop.id);
  if (!def || msg.rev === undefined) return null;
  const store = session.ctx.store;
  const save = store.readSave(session.account, session.charId, "MAIN");
  const key = "mart:" + msg.rev + ":" + msg.ask;
  const state = save?.authority?.[def.storage];
  const { weekday } = marketClock(Date.now());
  const visible = def.weekdays.includes(weekday) ? def.facts : def.basic;
  const old = state?.facts ?? [];
  const added = visible.filter((fact) => !old.includes(fact));
  const facts = [...new Set([...old, ...added])];
  const items = Object.entries(def.gift);
  const fits = items.every(([id, n]) => {
    const count = save?.data?.bag?.[id] ?? 0;
    return safeCount(count) && count + n <= 9999;
  });
  const reward = !state?.claimed && def.facts.every((fact) => facts.includes(fact)) && fits;
  if (!added.length && !reward && !save?.authority?.receipts?.some((row) => row.key === key)) return null;
  return transact(store, session, {
    key, fingerprint: JSON.stringify(["visit", shop.id]), rev: msg.rev, why: "a market visit",
    decide(data, authority) {
      if (!object(data?.bag) || !object(data?.progress)) throw new ActionError("moved", "请先同步角色存档。");
      authority[def.storage] = { facts, claimed: !!state?.claimed || reward };
      if (!projectMarketSavvy(data, authority)) throw new ActionError("moved", "市场知识存档格式错误。");
      if (reward) for (const [id, n] of items) data.bag[id] = (data.bag[id] ?? 0) + n;
      return {
        delta: { flags: reward ? [...added, def.claim] : added, ...(reward ? { items: def.gift } : {}) },
        reply: { op: "seen", permit: null, ...(reward ? { savvy: items } : {}) },
      };
    },
  });
}
