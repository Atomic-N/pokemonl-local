import fs from "node:fs";
import { Ra as verifyNativeSave } from "../../site/assets/src-DwQVvo-u.js";
import { Vb as nativeCap } from "../../site/assets/names-zzNKPH-T.js";
import { ActionError } from "./settlement.mjs";
import { registerCaught } from "./mon-save.mjs";
import { evolvedByTrade, tradeHoldingEvolution } from "./trade-evolution.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const species = new Map(wiki.species.map((m) => [m.n, m]));
const items = new Map(wiki.items.map((item) => [item.id, item]));
const PC_END = 79 * 30;
// Gift and starter creatures are ordinary individuals once they are in the
// party; the UID and receipt checks are what stop duplication.
const allowed = new Set(["caught", "trade", "gift", "starter"]);
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const fail = (text) => { throw new ActionError("trade", text); };
const uid = (s) => typeof s === "string" && /^[a-z0-9]{8,16}$/.test(s);

export function decodeTradeMon(raw) {
  if (!Array.isArray(raw) || raw.length > 1) fail("每次每方最多交换一只普通宝可梦。");
  if (!raw.length) return undefined;
  const r = raw[0];
  if (!["party", "box"].includes(r?.from) || !count(r.i, 0, r.from === "party" ? 5 : PC_END - 1) ||
      !uid(r.uid) || !count(r.national, 1, 10000) || !count(r.level, 1, 100)) fail("个体报价无效。");
  return { from: r.from, i: r.i, uid: r.uid, national: r.national, level: r.level };
}

export function tradeBadges(snapshot) {
  const flags = snapshot?.data?.progress?.flags;
  return new Set((Array.isArray(flags) ? flags : []).filter((f) => typeof f === "string" && /^badge\.[a-z0-9_-]+$/i.test(f))).size;
}

function bare(party, box) {
  return { x: 0, z: 0, lead: 0, rest: { x: 0, z: 0 }, party, ...(box ? { box } : {}) };
}

export function sourceTradeMon(save, ref) {
  if (!ref) return undefined;
  const party = save?.data?.party, box = save?.data?.box;
  if (!Array.isArray(party) || party.length > 6 || (box !== undefined && !Array.isArray(box))) fail("队伍存档格式无效。");
  // The game's PC view can reorder rows. Its receipt resolver uses UID first.
  const mon = ref.from === "party" ? party[ref.i] : box?.find((entry) => entry?.uid === ref.uid);
  if (!mon || mon.uid !== ref.uid || mon.national !== ref.national || mon.level !== ref.level ||
      [...party, ...(box ?? [])].filter((m) => m?.uid === ref.uid).length !== 1) fail("找不到报价中的唯一宝可梦，请重新选择。");
  const info = species.get(mon.national);
  // A plain trade evolution is allowed: it happens on arrival. The item-held
  // kinds stay out because evolving that way would also need the item eaten.
  // An egg has no moves yet; the client marks it with an egg counter and no
  // origin, or with how "egg". Anything else keeps the caught/trade origins.
  const isEgg = mon.egg !== undefined;
  if (isEgg ? !count(mon.egg, 0, 100000) || (mon.how !== undefined && mon.how !== "egg") : !allowed.has(mon.how)) {
    fail("只能交换已捕获、交换过的普通个体或蛋。");
  }
  if (!info || mon.locked || mon.crystal || (mon.tier ?? 0) > 0) {
    fail("只能交换普通个体、礼赠个体或蛋；锁定与超规格个体暂不支持。");
  }
  // A held item travels with the creature; key items cannot leave the account.
  if (mon.item !== undefined) {
    const held = items.get(mon.item);
    if (!held || held.pocket === "key") fail("携带的道具不能交换（钥匙类或未知道具）。");
  }
  // An egg carries no nature, grades or moves yet.
  if ((!isEgg && (!count(mon.nature, 0, 30) || !Array.isArray(mon.grades) || mon.grades.length !== 6 ||
      !Array.isArray(mon.moves) || !mon.moves.some(Boolean))) || verifyNativeSave(bare([mon]))) {
    fail("此个体的原生保存格式不完整。");
  }
  if (ref.from === "party" && !party.some((other, i) => i !== ref.i && other && other.egg === undefined)) {
    fail("队伍须保留至少一只非蛋宝可梦。");
  }
  if (ref.from === "box" && (!count(mon.pc, 0, PC_END - 1) || lockedBox(save.data, mon.pc))) fail("不能从锁定或无效的电脑箱报价。");
  return structuredClone(mon);
}

export function applyTradeMon(data, from, incoming, badges) {
  if (!from && !incoming) return {};
  if (!Array.isArray(data.party) || !objectBox(data.box)) fail("请先保存队伍和电脑箱。");
  const deltas = {};
  if (incoming && [...data.party, ...(data.box ?? [])].some((m) => m?.uid === incoming.uid)) fail("对方存档已经有同编号个体。");
  if (from?.from === "party") {
    const leading = data.party[data.lead]?.uid;
    data.party.splice(from.i, 1);
    data.lead = Math.max(0, data.party.findIndex((mon) => mon?.uid === leading));
    if (Number.isInteger(data.sel)) data.sel = Math.min(data.sel, data.party.length - 1);
  } else if (from) {
    const index = data.box?.findIndex((m) => m?.uid === from.uid) ?? -1;
    if (index < 0) fail("找不到电脑箱中的报价个体。");
    data.box.splice(index, 1);
  }
  if (from) deltas.take = [from];
  if (incoming) {
    // Trade evolution happens with the hand-over: the recipient's save and
    // the receipt both carry the evolved species, so the client shows it.
    // A held item can carry the evolution itself and is spent doing it.
    const heldEvolution = incoming.item ? tradeHoldingEvolution(incoming.national, incoming.item) : null;
    const evolved = heldEvolution ?? evolvedByTrade(incoming.national);
    const arrived = evolved ? { ...incoming, national: evolved } : incoming;
    if (heldEvolution) delete arrived.item;
    if (arrived.level > nativeCap(badges)) fail("对方徽章不足，无法接收这个等级的宝可梦。");
    const box = (data.box ??= []);
    if (box.length >= PC_END) fail("对方电脑箱已满。");
    const taken = new Set(box.map((m) => m?.pc));
    let slot = 0;
    while (slot < PC_END && (taken.has(slot) || lockedBox(data, slot))) slot++;
    const mon = { ...arrived, ...(arrived.egg === undefined ? { how: "trade" } : {}), pc: slot };
    if (slot >= PC_END || verifyNativeSave(bare([], [mon]))) fail("没有可用的未锁定电脑箱空位。");
    box.push(mon);
    // An egg is not a capture: the Pokédex entry appears when it hatches.
    if (mon.egg === undefined) registerCaught(data.progress, mon.national);
    deltas.give = [mon]; deltas.toBox = true;
  }
  return deltas;
}
const TRADE_HISTORY_LIMIT = 8192;
export function recordTradeOwnership(authority, delta) {
  if (!delta.take?.length && !delta.give?.length) return;
  const gone = new Set(authority.trade?.gone ?? []), awaiting = new Set(authority.trade?.awaiting ?? []);
  for (const ref of delta.take ?? []) { gone.add(ref.uid); awaiting.delete(ref.uid); }
  for (const mon of delta.give ?? []) { gone.delete(mon.uid); awaiting.add(mon.uid); }
  if (gone.size > TRADE_HISTORY_LIMIT) fail("该角色的交易记录已满。");
  authority.trade = { gone: [...gone], awaiting: [...awaiting] };
}

// A receipt ID in a cloud snapshot is not proof that its party/box payload
// already includes the asset changes. Never let an older party resurrect a UID.
export function projectTradeSnapshot(data, ownership) {
  if (!ownership) return true;
  if (!Array.isArray(data?.party) || !objectBox(data.box)) return false;
  const withdrawn = new Set(ownership.gone);
  const survivors = data.party.flatMap((mon, at) => withdrawn.has(mon?.uid) ? [] : [{ at, mon }]);
  const box = data.box?.filter((mon) => !withdrawn.has(mon?.uid)) ?? [];
  if (data.party.length && !survivors.length) return false;
  const seen = new Map();
  for (const mon of [...survivors.map(({ mon }) => mon), ...box]) if (mon?.uid) seen.set(mon.uid, (seen.get(mon.uid) ?? 0) + 1);
  if ((ownership.awaiting ?? []).some((id) => seen.get(id) !== 1)) return false;
  if (survivors.length !== data.party.length) {
    const remap = (at) => survivors.findIndex((row) => row.at === at);
    data.lead = Math.max(0, remap(data.lead));
    if (Array.isArray(data.sel)) data.sel = data.sel.map(remap).filter((at) => at >= 0);
    else if (Number.isInteger(data.sel)) data.sel = Math.max(0, remap(data.sel));
    data.party = survivors.map(({ mon }) => mon);
  }
  if (data.box) data.box = box;
  return true;
}
const objectBox = (box) => box === undefined || Array.isArray(box);
const lockedBox = (data, pc) => Array.isArray(data.pcBoxes?.locked) && data.pcBoxes.locked.includes(Math.floor(pc / 30));
