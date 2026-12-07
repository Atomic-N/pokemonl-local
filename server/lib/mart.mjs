import fs from "node:fs";
import { _s as marketClock, hs as marketDiscount, Ts as rotatingStock, ds as purchaseGifts, ks as nextStamp } from "../../site/assets/names-zzNKPH-T.js";
import { sa as stampKeyPrefix } from "../../site/assets/src-DwQVvo-u.js";
import { ActionError, transact } from "./settlement.mjs";
import { celadonDepartment, departmentStoreIds, goldenrodDepartment, standardMartRooms } from "./mart-locations.mjs";
import { buySeason, permitTown, quote, seasonOf, requireSeason } from "./permits.mjs";
import { visitSavvy } from "./mart-savvy.mjs";

const dictionaries = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const shops = new Map(dictionaries.shops.map((shop) => [shop.id, shop]));
const items = new Map(dictionaries.items.map((item) => [item.id, item]));
const stampShops = dictionaries.shops.filter((shop) => shop.stamps);
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const quantity = (n) => Number.isSafeInteger(n) && n > 0 && n <= 999;
const stockRow = (list, id) => list?.find((row) => row.item === id);
const safeTotal = (n) => Number.isSafeInteger(n) && n >= 0;
const itemError = (text) => new ActionError("item", text);
const departmentStores = new Set(departmentStoreIds);
// Every counter sells permits for its own town, so a stall can be opened
// wherever that town's shops are.
const permitShops = new Map([
  ...standardMartRooms.map(([id, world]) => [id, world]),
  ...departmentStoreIds.map((id) => [id, id === celadonDepartment.id ? celadonDepartment.world : goldenrodDepartment.world]),
]);
function openStalls(session, world) {
  try { return session.ctx.channels?.stalls?.listing("world:" + world).length ?? 0; } catch { return 0; }
}
function permitLine(session, shop) {
  const world = permitShops.get(shop.id);
  if (!world) return null;
  const save = session.ctx.store.readSave(session.account, session.charId, "MAIN");
  const q = quote(world, openStalls(session, world), seasonOf(save?.authority, world));
  return [q.town, q.price, q.until, q.tax, q.free, q.waiting];
}
const outlets = new Map(standardMartRooms.map(([id, world, house]) => [id, ["world:" + world, [`room:${world}:${house}:0`]]]));
for (const department of [celadonDepartment, goldenrodDepartment]) {
  const region = "world:" + department.world;
  const room = (floor) => "room:" + department.world + ":" + department.house + ":" + floor;
  outlets.set(department.id, [region, department.cashierFloors.map(room)]);
  if (department.vendingFloor !== undefined) {
    outlets.set("vending-celadon", [region, [room(department.vendingFloor)]]);
  }
}
// The wiki catalog preserves the pools but not the authored seed IDs. Bind
// only these inspected single groups to the IDs from the shipped shop data.
const rotatingGroups = new Map([
  ["cerulean-poke-mart", ["catch-of-the-week", "Catch of the Week"]],
  ["saffron-poke-mart", ["silph-seconds", "Silph seconds"]],
  ["vermilion-poke-mart", ["imports", "Imports off the boats"]],
]);
function requireOutlet(session, shop) {
  const outlet = outlets.get(shop);
  if (outlet && (!session.joined || !session.shown || session.event || session.seam || session.watch || session.wildLab ||
      session.region !== outlet[0] || !outlet[1].includes(session.place))) {
    throw new ActionError("place", "请先进入该商店，再到柜台办理。");
  }
}

// The client stores this view in progress.market.stamps. Never let a cloud
// snapshot replace the server-owned count; leave unrelated market state alone.
export function projectMarketStamps(data, authority) {
  const managed = authority?.marketStamps;
  const existing = data?.progress?.market;
  if (existing?.stamps === undefined && !managed) return true;
  if (!object(data?.progress) || (existing !== undefined && !object(existing)) ||
      (existing?.stamps !== undefined && !object(existing.stamps))) return false;
  const market = data.progress.market ??= {};
  const stamps = market.stamps ??= {};
  for (const { id } of stampShops) {
    const count = managed?.[id];
    if (Number.isSafeInteger(count) && count > 0) stamps[id] = count;
    else delete stamps[id];
  }
  if (!Object.keys(stamps).length) delete market.stamps;
  if (!Object.keys(market).length) delete data.progress.market;
  return true;
}

function rawLines(msg) {
  if (msg.op !== "cart") return [{ item: msg.item, n: msg.n }];
  if (!Array.isArray(msg.lines) || msg.lines.length < 1 || msg.lines.length > 32) throw itemError("购物车商品数量不符合规则。");
  return msg.lines;
}

function listing(shop, line, cart, day, badges) {
  if (cart && (line.floor !== undefined || line.slot !== undefined)) {
    if (!Number.isSafeInteger(line.floor) || !Number.isSafeInteger(line.slot) || line.floor < 0 || line.slot < 0) return;
    // The client sends the physical room floor (lobby = 0). A department
    // store's wiki drops the service lobby, so its first shelf floor is index 0.
    const index = departmentStores.has(shop.id) ? line.floor - 1 : line.floor;
    if (index < 0) return;
    return stockRow(shop.floors?.[index]?.shelves?.[line.slot]?.stock, line.item);
  }
  const regular = stockRow(shop.stock, line.item);
  if (regular) return regular;
  const expected = rotatingGroups.get(shop.id);
  const group = shop.rotating?.length === 1 ? shop.rotating[0] : null;
  if (!expected || !group || group.label !== expected[1]) return undefined;
  return stockRow(rotatingStock(shop.id, { ...group, id: expected[0] }, day, badges), line.item);
}

export function mart(session, msg) {
  const reply = (fields) => session.send({ t: "mart", ask: msg.ask, ...fields });
  try {
    if (!Number.isSafeInteger(msg.ask) || msg.ask <= 0) throw new ActionError("request", "柜台缺少有效的请求编号。");
    const shop = shops.get(msg.mart);
    if (!shop) throw itemError("这个柜台不存在。");
    if (msg.op === "visit") {
      requireOutlet(session, shop.id);
      const permit = permitLine(session, shop);
      const receipt = visitSavvy(session, msg, shop);
      if (receipt) {
        session.send({ t: "settled", ...receipt.entry, quiet: true });
        return reply({ ...receipt.reply, permit });
      }
      return reply({ op: "seen", permit });
    }
    if (!["buy", "sell", "cart"].includes(msg.op)) throw new ActionError("operation", "这个柜台暂时只处理买卖与购物车结算。");
    if (shop.kind === "machine" && msg.op !== "buy") throw new ActionError("operation", "售货机只接受直接购买。");
    const sell = msg.op === "sell";
    const lines = rawLines(msg).map((line) => {
      if (!object(line) || !items.has(line.item) || !quantity(line.n)) throw itemError("商品或数量无效。");
      return { item: line.item, n: line.n, floor: line.floor, slot: line.slot };
    });
    // A brand-new character can still be on revision 0, and the native till
    // does not always send one: the trusted desk settles against the save it
    // holds. TRUST_CLIENT=0 keeps the strict "saved first" rule.
    const trust = process.env.TRUST_CLIENT !== "0";
    const rev = trust ? (msg.rev ?? session.ctx.store.readSave(session.account, session.charId, "MAIN")?.rev ?? 0) : msg.rev;
    if (!Number.isSafeInteger(rev) || (!trust && rev < 1)) throw new ActionError("moved", "请先保存角色再结账。");
    const receipt = transact(session.ctx.store, session, {
      key: "mart:" + rev + ":" + msg.ask,
      fingerprint: JSON.stringify([msg.op, msg.mart, lines]),
      rev, why: sell ? "a sale" : "a purchase",
      decide(data, authority) {
        requireOutlet(session, shop.id);
        if (!object(data?.bag) || !object(data.progress) || !safeTotal(data.progress.money)) {
          throw new ActionError("moved", "这个角色的存档还未准备好。");
        }
        const badges = new Set((Array.isArray(data.progress.flags) ? data.progress.flags : []).filter(
          (flag) => typeof flag === "string" && flag.startsWith("badge."),
        )).size;
        const changes = new Map();
        const { day, weekday } = marketClock(Date.now());
        let total = 0;
        // A vendor permit is a season, not shelf stock: it is priced by the
        // town and recorded in the save's authority, never in the bag.
        const permitWorld = !sell && lines.length === 1 && lines[0].item === "vendorPermit" ? permitShops.get(shop.id) : null;
        if (!sell && lines[0].item === "vendorPermit" && !permitWorld) {
          throw itemError("这家柜台不发摆摊许可证。");
        }
        if (permitWorld) {
          const price = quote(permitWorld, openStalls(session, permitWorld), seasonOf(authority, permitWorld)).price;
          if (data.progress.money < price) throw new ActionError("money", "余额不足。");
          buySeason(authority, permitWorld, openStalls(session, permitWorld));
          data.progress.money -= price;
          return { delta: { money: -price }, reply: { op: "bought", item: "vendorPermit", n: 1, money: price, total: price } };
        }
        for (const line of lines) {
          const item = items.get(line.item);
          const row = sell ? null : listing(shop, line, msg.op === "cart", day, badges);
          const base = sell ? item.sell : row?.price;
          if (!Number.isSafeInteger(base) || base <= 0 || (!sell && badges < (row?.badges ?? 0))) {
            throw itemError(sell ? "这件商品不收购。" : "该商品未上架，或尚未达到购买条件。");
          }
          if (!sell && Array.isArray(row.days) && !row.days.includes(weekday)) {
            throw itemError("该商品在当前游戏星期不出售。");
          }
          const price = sell ? base : Math.max(1, Math.round(base * (1 - marketDiscount(shop, line.item, weekday))));
          total += price * line.n;
          changes.set(line.item, (changes.get(line.item) ?? 0) + (sell ? -line.n : line.n));
        }
        const money = sell ? total : -total;
        const balance = data.progress.money + money;
        if (!safeTotal(total) || !safeTotal(balance)) throw new ActionError("money", "余额不足或金额超出限制。");
        const ordered = [...changes];
        const gifts = new Map();
        if (!sell) for (const [item, n] of ordered) {
          for (const [gift, count] of purchaseGifts(shop, item, n)) {
            if (!items.has(gift) || !safeTotal(count) || count === 0) throw itemError("批购赠品配置无效。");
            gifts.set(gift, (gifts.get(gift) ?? 0) + count);
          }
        }
        for (const [id, n] of gifts) changes.set(id, (changes.get(id) ?? 0) + n);
        // Native machines draw once per paid purchase, not once per unit.
        const bonus = shop.kind === "machine" && msg.op === "buy" && Number.isFinite(shop.bonus) &&
          shop.bonus > 0 && shop.bonus <= 1 && Math.random() < shop.bonus;
        if (bonus) {
          const { item } = lines[0];
          changes.set(item, changes.get(item) + 1);
        }
        let stamp, counters;
        if (!sell && shop.stamps) {
          const count = authority.marketStamps?.[shop.id] ?? 0;
          const result = nextStamp(shop, count, total);
          if (result.stamp) {
            (authority.marketStamps ??= {})[shop.id] = result.next;
            counters = { [stampKeyPrefix + shop.id]: result.next };
            stamp = { stamps: result.stamps, ...(result.reward ? { reward: result.reward } : {}) };
            for (const [id, n] of Object.entries(result.reward ?? {})) {
              if (!items.has(id) || !safeTotal(n) || n === 0) throw itemError("集章奖品配置无效。");
              changes.set(id, (changes.get(id) ?? 0) + n);
            }
          }
        }
        if (!projectMarketStamps(data, authority)) throw itemError("集章存档格式错误。");
        for (const [id, n] of changes) {
          const have = Object.hasOwn(data.bag, id) ? data.bag[id] : 0;
          const next = have + n;
          const cap = items.get(id).pocket === "key" ? 1 : id === "coins" ? 999999 : 9999;
          if (!safeTotal(have) || !safeTotal(next) || (!sell && next > cap)) {
            throw itemError("库存不足，或该道具持有量超出限制。");
          }
          if (next > 0) data.bag[id] = next;
          else delete data.bag[id];
        }
        data.progress.money = balance;
        const extras = sell ? {} : { gifts: [...gifts], ...(stamp ? { stamp } : {}), ...(bonus ? { bonus: true } : {}) };
        return {
          delta: { money, items: Object.fromEntries(changes), ...(counters ? { counters } : {}) },
          reply: msg.op === "cart"
            ? { op: "paid", total, lines: ordered, ...extras }
            : { op: sell ? "sold" : "bought", item: lines[0].item, n: lines[0].n, money: total, total, ...extras },
        };
      },
    });
    session.send({ t: "settled", ...receipt.entry, quiet: true });
    reply(receipt.reply);
  } catch (error) {
    if (!(error instanceof ActionError)) session.ctx.log("mart error: " + error.message);
    reply({ op: "no", why: error instanceof ActionError ? error.why : "local", text: error instanceof ActionError ? error.message : "结算失败，请重新打开柜台。" });
  }
}
