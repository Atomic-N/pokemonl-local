import { ActionError, transact } from "./settlement.mjs";

const PRICE_CAP = 50000;
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const ref = (v) => !!v && typeof v === "object" && (v.from === "party" || v.from === "box") &&
  Number.isSafeInteger(v.i) && typeof v.uid === "string";
const fail = (why, text) => { throw new ActionError(why, text); };

/*
 * The collectors buy rare creatures. The client quotes a price with its own
 * formula and removes the creature locally, so the server accepts that price
 * within a cap and performs the removal itself exactly once.
 */
export function buyCreature(session, msg) {
  if (typeof msg.who !== "string" || !msg.who) fail("collector", "不知道是哪位收藏家。");
  if (!ref(msg.ref)) fail("collector", "报价里的个体无效。");
  if (!count(msg.price, 1, PRICE_CAP)) fail("price", "这个价格超出了收购上限。");
  const price = msg.price;
  const where = msg.ref.from, at = msg.ref.i, uid = msg.ref.uid;
  return transact(session.store ?? session.ctx.store, session, {
    key: "collector:" + msg.who + ":" + uid + ":" + (msg.rev ?? 0),
    fingerprint: JSON.stringify([msg.who, where, at, uid, price]), rev: msg.rev, why: "a collector's purchase",
    decide(data) {
      const list = where === "party" ? data?.party : data?.box;
      if (!Array.isArray(list) || !data?.progress || !count(data.progress.money, 0, Number.MAX_SAFE_INTEGER)) {
        fail("moved", "存档未准备好。");
      }
      const found = list.findIndex((mon) => mon?.uid === uid);
      if (found < 0) fail("moved", "这个个体已经不在原来的位置了。");
      const mon = list[found];
      if (mon.egg !== undefined) fail("collector", "蛋不收。");
      if (where === "party" && list.filter((entry) => entry?.egg === undefined).length < 2) {
        fail("collector", "队伍里至少要留一只宝可梦。");
      }
      list.splice(found, 1);
      if (where === "party") {
        const leading = data.party[data.lead]?.uid;
        data.lead = Math.max(0, data.party.findIndex((entry) => entry?.uid === leading));
        if (Number.isInteger(data.sel)) data.sel = Math.min(data.sel, data.party.length - 1);
      }
      data.progress.money += price;
      return { delta: { money: price, take: [{ from: where, i: at, uid, national: mon.national, level: mon.level }] }, reply: null };
    },
  });
}
