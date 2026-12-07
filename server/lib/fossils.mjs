import fs from "node:fs";
import { randomInt } from "node:crypto";
import { mintMonUid, registerCaught, savedGender } from "./mon-save.mjs";
import { la as firstFreeBoxSlot, ya as fitsParty } from "../../site/assets/src-DwQVvo-u.js";
import { Pr as parseFossil, Mr as fullPotentialOdds, Oy as parseRoom,
  Uv as rollGrades, X_ as defaults, Z_ as natures } from "../../site/assets/names-zzNKPH-T.js";
import { ActionError, transact } from "./settlement.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const species = new Map(wiki.species.map((row) => [row.n, row]));
// ROM interiors supply researchers at runtime. For now restrict the action to
// indoor rooms in the known revival cities, not individual researcher desks.
const revivalCities = new Map([
  ["cinnabar", "kanto"], ["pewter", "kanto"], ["rustboro", "hoenn"], ["oreburgh", "sinnoh"],
]);
const random = () => randomInt(0x1000000) / 0x1000000;
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

export function gradeGatheredFossil(item, depth) {
  const fossil = parseFossil(item);
  if (!fossil || fossil.tier !== 0) return item;
  const tier = depth >= 0.8 ? 3 : depth >= 0.4 ? 2 : 1;
  return item + "_" + tier;
}

function newMon(national, tier, met, city) {
  const info = species.get(national);
  if (!info) throw new ActionError("item", "该化石的图鉴数据还没载入。");
  const level = 20;
  const learned = info.learn?.level ?? [];
  const moves = [...new Set(learned.filter(([lv]) => lv <= level).map(([, id]) => id))].slice(-4);
  while (moves.length < 4) moves.push(0);
  const full = randomInt(100) < fullPotentialOdds[tier];
  const gradeTotal = full ? 18 : tier === 1 ? randomInt(15, 18) : randomInt(16, 18);
  return {
    ...defaults, national, level, uid: mintMonUid(), how: "gift", // "fossil" is not a valid origin in the native save schema; receipt below retains the revival reason.
    grades: rollGrades(info.base, random, undefined, undefined, gradeTotal),
    nature: randomInt(natures.length), ...savedGender(info.gender, random()),
    friendship: 70, moves, rare: 0,
    met, metAt: city, metLv: level, metOn: Date.now(),
  };
}

export function reviveFossil(session, msg) {
  const no = (why, text) => session.send({ t: "dig", op: "no", why, text });
  try {
    const room = parseRoom(session.place), met = revivalCities.get(room?.world);
    if (!met) throw new ActionError("site", "请到有化石复活设施的城市室内办理。");
    const item = typeof msg.item === "string" && msg.item.length <= 48 ? msg.item : "";
    const fossil = item && parseFossil(item);
    // The revival dialogue only lists graded finds; ordinary fossils are reserved for story quests.
    if (!fossil || fossil.tier < 1) throw new ActionError("item", "复活机需要有品级的挖掘化石。");
    // Revision 0 is a valid brand-new save, and the machine is often reached
    // without one. Trusted mode settles against the save it holds; the strict
    // TRUST_CLIENT=0 desk still insists on a saved revision.
    const trust = process.env.TRUST_CLIENT !== "0";
    const rev = trust ? (msg.rev ?? session.ctx.store.readSave(session.account, session.charId, "MAIN")?.rev ?? 0) : msg.rev;
    if (!Number.isSafeInteger(rev) || (!trust && rev < 1)) throw new ActionError("moved", "请先保存角色，再启动复活机。");
    const receipt = transact(session.ctx.store, session, {
      key: "revive:" + rev,
      fingerprint: item,
      rev,
      why: item + " fossil revived",
      decide(data) {
        if (!isObject(data?.bag) || !isObject(data.progress) || !Array.isArray(data.party) ||
          (data.box !== undefined && !Array.isArray(data.box))) {
          throw new ActionError("moved", "角色存档尚未准备好。");
        }
        const have = Object.hasOwn(data.bag, item) ? data.bag[item] : 0;
        if (!Number.isSafeInteger(have) || have < 1) throw new ActionError("item", "背包里没有这块化石。");
        const mon = newMon(fossil.national, fossil.tier, met, room.world);
        const toBox = !fitsParty(data.party.length);
        if (toBox) {
          data.box ??= [];
          mon.pc = firstFreeBoxSlot(data.box);
          data.box.push(mon);
        } else data.party.push(mon);
        registerCaught(data.progress, mon.national);
        if (have === 1) delete data.bag[item];
        else data.bag[item] = have - 1;
        return { delta: { items: { [item]: -1 }, give: [mon], ...(toBox ? { toBox: true } : {}) }, reply: null };
      },
    });
    session.send({ t: "settled", ...receipt.entry });
  } catch (error) {
    if (!(error instanceof ActionError)) session.ctx.log("fossil revival: " + error.message);
    no(error instanceof ActionError ? error.why : "local", error instanceof ActionError ? error.message : "复活机未能完成结算，请重试。");
  }
}
