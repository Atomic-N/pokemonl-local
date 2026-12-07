import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActionError, transact } from "./settlement.mjs";
import { requireSeason } from "./permits.mjs";
import { Ra as verifySave } from "../../site/assets/src-DwQVvo-u.js";

const PC_END = 79 * 30;
const bare = (party, box) => ({ x: 0, z: 0, lead: 0, rest: { x: 0, z: 0 }, party, ...(box ? { box } : {}) });
const lockedBox = (data, pc) => Array.isArray(data?.pcBoxes?.locked) && data.pcBoxes.locked.includes(Math.floor(pc / 30));
function slotOf(data) {
  const box = (data.box ??= []);
  if (box.length >= PC_END) fail("full", "对方的电脑箱已满。");
  const taken = new Set(box.map((mon) => mon?.pc));
  let slot = 0;
  while (slot < PC_END && (taken.has(slot) || lockedBox(data, slot))) slot++;
  return slot;
}

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const items = new Map(wiki.items.map((row) => [row.id, row]));
const MAX_FILE = 4 * 1024 * 1024;
const MAX_STALLS = 400;
const MAX_LOTS = 12;
const STALL_MS = Number(process.env.STALL_MS ?? 12 * 3600 * 1000);
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const place = (v) => typeof v === "string" && /^world:[a-z0-9-]{1,55}$/.test(v);
const title = (v) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 24) : "";
const fail = (why, text) => { throw new ActionError(why, text); };
const stackCap = (item) => item.pocket === "key" ? 1 : item.id === "coins" ? 999999 : 9999;

/*
 * Player stalls. Only items are offered for sale in this build: a sold lot is
 * a bag stack held by the server, so close/collect can hand everything back
 * through the delivery mail without touching the owner's party.
 * The keeper creature stays in its owner's save; it only minds the counter.
 */
export class StallService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "stalls.json");
    this.rows = [];
    this.buying = null;
    this.locked = false;
    try {
      const stat = fs.statSync(this.file);
      if (!stat.isFile() || stat.size > MAX_FILE) throw Error("stall file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.stalls)) throw Error("stall file format");
      if (data.buying) {
        const p = data.buying;
        if (typeof p.stall !== "string" || !Number.isSafeInteger(p.lot) || !Number.isSafeInteger(p.n) ||
            !Number.isSafeInteger(p.money) || typeof p.key !== "string") throw Error("invalid stall journal");
        this.buying = { stall: p.stall, lot: p.lot, n: p.n, money: p.money, key: p.key, account: p.account, char: p.char };
      }
      for (const row of data.stalls) {
        if (typeof row?.id !== "string" || !place(row.place) || typeof row.owner !== "string" ||
            typeof row.ownerChar !== "string" || !Array.isArray(row.lots) || !object(row.takings)) throw Error("invalid stall");
        this.rows.push(row);
      }
      this.recoverBuy();
      try { this.sweep(); } catch (error) { manager_sweep(this, error); }
    } catch (error) {
      if (error.code !== "ENOENT") { this.locked = true; this.rows = []; manager.log("stalls disabled: " + error.message); }
    }
  }

  ensure() { if (this.locked) fail("storage", "摊位存档暂不可用，原文件已保留。"); }

  // A creature lot leaves its owner's save when the shelf is stocked and is
  // handed to whoever buys it.
  returnMon(data, mon) {
    if (!Array.isArray(data.party) || (data.box !== undefined && !Array.isArray(data.box))) fail("moved", "存档未准备好。");
    const box = (data.box ??= []);
    const slot = slotOf(data);
    const placed = { ...mon, how: "trade", pc: slot };
    if (verifySave(bare([], [placed]))) fail("full", "没有可用的电脑箱空位。");
    box.push(placed);
    return placed;
  }

  // A sale touches two records: the buyer's save and this stall row. The row
  // is journaled first, so a crash either rolls it back or finishes it.
  recoverBuy() {
    const pending = this.buying;
    if (!pending) return;
    const buyer = Object.values(this.store.accounts.users).find((row) => row.id === pending.account);
    const save = buyer && this.store.readSave(buyer, pending.char, "MAIN");
    const done = (save?.authority?.receipts ?? []).some((row) => row.key === pending.key);
    if (done) { this.buying = null; this.write(this.rows, null); return; }
    const rows = this.rows.map((row) => row.id !== pending.stall ? row : {
      ...row,
      lots: row.lots.map((lot, at) => at === pending.lot ? { ...lot, n: lot.n + pending.n } : lot),
      takings: { ...row.takings, money: Math.max(0, row.takings.money - pending.money) },
    });
    this.buying = null;
    this.write(rows, null);
  }

  write(rows, buying = this.buying) {
    const text = JSON.stringify({ version: 1, stalls: rows, ...(buying ? { buying } : {}) });
    if (Buffer.byteLength(text) > MAX_FILE) fail("full", "摊位存档已满。");
    fs.writeFileSync(this.file + ".tmp", text, { flush: true });
    fs.renameSync(this.file + ".tmp", this.file);
    this.rows = rows;
    this.buying = buying;
  }

  // Public list: whatever the client needs to draw and price the counter.
  view(row) {
    return { id: row.id, place: row.place, x: row.x, z: row.z, f: row.f, title: row.title,
      owner: row.ownerName, ownerName: row.ownerName, ownerChar: row.ownerChar,
      keeper: row.keeper, at: row.at, until: row.until,
      lots: row.lots.map(({ _full, _from, ...rest }) => ({ ...rest })) };
  }

  // A stall runs for twelve hours and then packs itself up: unsold stock and
  // the till go to the owner by mail, so nothing is stranded on the server.
  sweep(now = Date.now()) {
    // A shelf that still holds creatures is left for its owner: creatures
    // cannot go through the item mail.
    const expired = this.rows.filter((row) => row.until <= now &&
      !row.lots.some((lot) => lot.mon !== undefined && lot.n > 0));
    if (!expired.length) return;
    for (const row of expired) {
      const items = {};
      for (const lot of row.lots) items[lot.item] = (items[lot.item] ?? 0) + lot.n;
      for (const [item, n] of Object.entries(row.takings.items ?? {})) items[item] = (items[item] ?? 0) + n;
      const account = Object.values(this.store.accounts.users).find((entry) => entry.id === row.owner);
      try {
        this.manager.mail?.deliver({ account, char: row.ownerChar, from: "your stall",
          subject: "Your stall closed", items, money: row.takings.money ?? 0, key: "stall-end:" + row.id });
      } catch (error) {
        this.manager.log("stall sweep mail failed: " + (error.message || error));
      }
    }
    this.write(this.rows.filter((row) => row.until > now));
  }

  listing(where) {
    if (!place(where)) return [];
    this.sweep();
    const now = Date.now();
    return this.rows.filter((row) => row.place === where && row.until > now).map((row) => this.view(row));
  }

  mine(row, account, char) { return row.owner === account.id && row.ownerChar === char.id; }

  own(account, char, where) {
    return this.rows.find((row) => row.place === where && row.until > Date.now() && this.mine(row, account, char)) ?? null;
  }

  deliver(account, char, subject, items, key) {
    const mail = this.manager.mail;
    if (!mail || (!Object.keys(items).length)) return;
    mail.deliver({ account, char, from: "your stall", subject, items, key });
  }

  handle(session, request) {
    const reply = (payload) => ({ ...payload });
    this.ensure();
    const op = request?.op;
    if (!["open", "edit", "close", "collect", "buy"].includes(op)) fail("operation", "这个版本的摊位只支持开张、改价、收钱、收摊和购买。");
    const account = session.account, char = session.character;
    if (!this.manager.parties.current(session) || !session.shown) fail("place", "请先让当前角色进入普通多人频道。");
    const store = this.store;
    const saved = store.readSave(account, char.id, "MAIN");
    if (!saved) fail("moved", "请先保存角色再操作摊位。");
    // transact() matches the receipt first, so a retry of the same request is
    // replayed even though its revision is now older than the save.
    if (!count(request.rev, 1, Number.MAX_SAFE_INTEGER)) fail("moved", "存档版本已变化，请重新打开摊位。");
    const where = session.place;
    if (!place(where)) fail("place", "只能在户外的世界地图摆摊。");

    if (op === "open") {
      if (this.own(account, char, where)) fail("exists", "你在这里已经有一个摊子了。");
      if (this.rows.length >= MAX_STALLS) fail("full", "服务器上的摊位已达上限。");
      const name = title(request.title) || (char.name + "的摊子").slice(0, 24);
      // The client may send the compact form (species first) or one with a UID.
      const keeper = request.keeper;
      const keeperUid = typeof keeper?.uid === "string" ? keeper.uid : null;
      const keeperSpecies = Number(Array.isArray(keeper) ? keeper[0] : keeper?.national);
      if (!keeper || !count(keeperSpecies, 1, 10000)) fail("keeper", "请指定一只留在摊前的宝可梦。");
      const party = Array.isArray(saved.data?.party) ? saved.data.party : [];
      const matches = party.filter((mon) => mon && mon.national === keeperSpecies && (keeperUid ? mon.uid === keeperUid : true));
      if (matches.length !== 1) fail("keeper", "留摊的宝可梦不在队伍里，或选择不唯一。");
      if (!Array.isArray(request.lots) || request.lots.length < 1 || request.lots.length > MAX_LOTS) fail("lots", "请放上 1–12 种商品。");
      const lots = [], taken = [];
      const box = Array.isArray(saved.data?.box) ? saved.data.box : [];
      for (const raw of request.lots) {
        if (!object(raw)) fail("lots", "货位格式无效。");
        if (raw.mon !== undefined) {
          // A creature lot carries the compact form; the UID picks the real
          // record out of this character's party or PC.
          const uid = raw.mon?.uid;
          if (typeof uid !== "string") fail("lots", "货位缺少个体编号。");
          if (!count(raw.price, 1, 1000000)) fail("lots", "价钱无效。");
          const at = party.findIndex((mon) => mon?.uid === uid);
          const boxed = at < 0 ? box.findIndex((mon) => mon?.uid === uid) : -1;
          const full = at >= 0 ? party[at] : boxed >= 0 ? box[boxed] : null;
          if (!full) fail("lots", "这个个体不在队伍或电脑箱里。");
          if (full.egg !== undefined) fail("lots", "蛋不能摆上货架。");
          if ([...party, ...box].filter((mon) => mon?.uid === uid).length !== 1) fail("lots", "个体编号不唯一。");
          if (lots.some((lot) => lot.uid === uid)) fail("lots", "同一个体只能占一个货位。");
          lots.push({ mon: raw.mon, uid, national: full.national, n: 1, price: raw.price, _full: full,
            _from: at >= 0 ? { from: "party", i: at } : { from: "box", i: boxed } });
          taken.push({ from: at >= 0 ? "party" : "box", i: at >= 0 ? at : boxed, uid, national: full.national, level: full.level });
          continue;
        }
        const item = items.get(raw.item);
        if (!item || item.pocket === "key") fail("lots", "这个道具不能摆摊。");
        if (!count(raw.n, 1, 999) || !count(raw.price, 1, 1000000)) fail("lots", "数量或价钱无效。");
        if (lots.some((lot) => lot.item === raw.item)) fail("lots", "同一种商品只能占一个位置。");
        lots.push({ item: raw.item, n: raw.n, price: raw.price });
      }
      const receipt = transact(store, session, {
        key: "stall:open:" + request.rev, fingerprint: JSON.stringify([where, name, keeper.uid, lots]), rev: request.rev,
        why: "a stall",
        decide(data, authority) {
          if (!object(data?.bag)) fail("moved", "背包存档未准备好。");
          // A stall needs a season running in this map.
          requireSeason(authority, where.slice(6));
          for (const lot of lots) {
            if (lot.mon !== undefined) continue;
            const have = Object.hasOwn(data.bag, lot.item) ? data.bag[lot.item] : 0;
            if (!count(have, 0, 9999) || have < lot.n) fail("needs", "背包里的数量不够摆这些商品。");
          }
          for (const lot of lots) {
            if (lot.mon !== undefined) continue;
            const next = data.bag[lot.item] - lot.n;
            if (next > 0) data.bag[lot.item] = next; else delete data.bag[lot.item];
          }
          for (const ref of taken) {
            if (ref.from === "party") {
              const leading = data.party[data.lead]?.uid;
              data.party.splice(ref.i, 1);
              data.lead = Math.max(0, data.party.findIndex((mon) => mon?.uid === leading));
              if (Number.isInteger(data.sel)) data.sel = Math.min(data.sel, data.party.length - 1);
            } else {
              const index = (data.box ?? []).findIndex((mon) => mon?.uid === ref.uid);
              if (index < 0) fail("moved", "电脑箱里的个体已经变化。");
              data.box.splice(index, 1);
            }
          }
          const itemDelta = Object.fromEntries(lots.filter((lot) => lot.mon === undefined).map((lot) => [lot.item, -lot.n]));
          return { delta: { items: itemDelta, ...(taken.length ? { take: taken } : {}) }, reply: null };
        },
      });
      const row = { id: randomUUID(), place: where, x: request.x, z: request.z, f: request.f, title: name,
        owner: account.id, ownerChar: char.id, ownerName: account.user, keeper, lots,
        at: Date.now(), until: Date.now() + STALL_MS, takings: { money: 0, items: {} } };
      this.write([...this.rows, row]);
      return { reply: receipt.reply, packet: { ...receipt.entry, quiet: true }, row };
    }

    if (op === "buy") {
      const service = this;
      const stall = this.rows.find((entry) => entry.id === request.id && entry.until > Date.now());
      if (!stall) fail("none", "这个摊位已经收摊了。");
      if (stall.place !== where) fail("place", "你不在这个摊位所在的地图。");
      if (this.mine(stall, account, char)) fail("own", "不能买自己摊上的东西。");
      const at = Number(request.lot);
      const lot = Number.isSafeInteger(at) ? stall.lots[at] : null;
      if (!lot) fail("lot", "货位无效。");
      const key = "stall:buy:" + stall.id + ":" + request.rev + ":" + at;
      // A retry must not take a second stack off the shelf, so the receipt is
      // looked up before any stock or money check.
      const existing = (saved.authority?.receipts ?? []).find((row) => row.key === key);
      if (existing) return { reply: {}, packet: { ...existing.entry, quiet: true }, row: stall };
      const monLot = lot.mon !== undefined;
      const n = monLot ? 1 : request.n;
      if (!count(n, 1, 999) || n > lot.n) fail("stock", "摊上的数量不够。");
      const total = lot.price * n;
      if (!count(total, 1, 1000000000)) fail("money", "金额超出限制。");
      const item = monLot ? null : items.get(lot.item);
      if (!monLot && !item) fail("lot", "这个货位已经失效。");
      if (monLot && !lot._full) fail("lot", "这个货位已经失效。");
      const before = this.rows;
      const next = this.rows.map((entry) => entry.id !== stall.id ? entry : {
        ...entry,
        lots: entry.lots.map((row, i) => i === at ? { ...row, n: row.n - n } : row),
        takings: { ...entry.takings, money: entry.takings.money + total },
      });
      this.write(next, { stall: stall.id, lot: at, n, money: total, key, account: account.id, char: char.id });
      let receipt;
      try {
        receipt = transact(store, session, {
          key, fingerprint: JSON.stringify([stall.id, at, n, total]), rev: request.rev, why: "a stall sale",
          decide(data) {
            if (!object(data?.bag) || !object(data?.progress) || !count(data.progress.money, 0, Number.MAX_SAFE_INTEGER)) {
              fail("moved", "存档未准备好。");
            }
            if (data.progress.money < total) fail("money", "钱不够。");
            if (monLot) {
              const placed = service.returnMon(data, lot._full);
              data.progress.money -= total;
              return { delta: { money: -total, give: [placed], toBox: true }, reply: null };
            }
            const have = Object.hasOwn(data.bag, lot.item) ? data.bag[lot.item] : 0;
            if (have + n > stackCap(item)) fail("busy", "背包放不下这些商品。");
            data.bag[lot.item] = have + n;
            data.progress.money -= total;
            return { delta: { money: -total, items: { [lot.item]: n } }, reply: null };
          },
        });
      } catch (error) {
        this.buying = null;
        this.write(before, null);
        throw error;
      }
      this.buying = null;
      this.write(next, null);
      return { reply: receipt.reply, packet: { ...receipt.entry, quiet: true }, row: next.find((entry) => entry.id === stall.id) };
    }

    const row = this.own(account, char, where);
    if (!row) fail("none", "你在这里没有开着的摊位。");

    if (op === "collect") {
      const items = { ...row.takings.items }, money = row.takings.money;
      if (!Object.keys(items).length && !money) fail("empty", "摊上还没有收入。");
      const receipt = transact(store, session, {
        key: "stall:collect:" + request.rev, fingerprint: JSON.stringify([row.id, items, money]), rev: request.rev,
        why: "the stall till", decide(data) {
          if (!object(data?.bag) || !object(data?.progress) || !count(data.progress.money, 0, Number.MAX_SAFE_INTEGER)) {
            fail("moved", "存档未准备好。");
          }
          const changes = {};
          for (const [item, n] of Object.entries(items)) {
            const have = Object.hasOwn(data.bag, item) ? data.bag[item] : 0;
            if (have + n > stackCap(items_().get(item))) fail("busy", "背包放不下摊上的收入，请腾出空间。");
            data.bag[item] = have + n;
            changes[item] = n;
          }
          data.progress.money += money;
          return { delta: { money, items: changes }, reply: null };
        },
      });
      this.write(this.rows.map((entry) => entry.id === row.id ? { ...entry, takings: { money: 0, items: {} } } : entry));
      return { reply: receipt.reply, packet: { ...receipt.entry, quiet: true }, row };
    }

    if (op === "edit") {
      const name = title(request.title) || row.title;
      const keep = Array.isArray(request.keep) ? request.keep : null;
      if (!keep || keep.length < 1 || keep.length > MAX_LOTS) fail("lots", "至少要保留一种商品。");
      const lots = [], returned = {};
      for (const entry of keep) {
        const at = entry?.i;
        const lot = Number.isSafeInteger(at) ? row.lots[at] : null;
        if (!lot) fail("lots", "商品位置无效。");
        if (!count(entry.price, 1, 1000000)) fail("lots", "价钱无效。");
        lots.push({ ...lot, price: entry.price });
      }
      const service = this;
      const prunedMons = [];
      for (const [at, lot] of row.lots.entries()) {
        if (keep.some((entry) => entry?.i === at)) continue;
        if (lot.mon !== undefined) {
          if (lot.n > 0) prunedMons.push(lot._full);
          continue;
        }
        returned[lot.item] = (returned[lot.item] ?? 0) + lot.n;
      }
      const receipt = transact(store, session, {
        key: "stall:edit:" + request.rev, fingerprint: JSON.stringify([row.id, name, lots, prunedMons.map((mon) => mon.uid)]),
        rev: request.rev, why: "a stall", decide(data) {
          if (!object(data?.bag)) fail("moved", "背包存档未准备好。");
          for (const [item, n] of Object.entries(returned)) {
            const have = Object.hasOwn(data.bag, item) ? data.bag[item] : 0;
            if (have + n > stackCap(items_().get(item))) fail("busy", "背包放不下下架的商品。");
            data.bag[item] = have + n;
          }
          const placed = prunedMons.map((mon) => service.returnMon(data, mon));
          return { delta: { items: returned, ...(placed.length ? { give: placed, toBox: true } : {}) }, reply: null };
        },
      });
      this.write(this.rows.map((entry) => entry.id === row.id ? { ...entry, title: name, lots } : entry));
      return { reply: receipt.reply, packet: { ...receipt.entry, quiet: true }, row };
    }

    // close
    const leftovers = {};
    for (const lot of row.lots) {
      if (lot.mon !== undefined || lot.n <= 0) continue;
      leftovers[lot.item] = (leftovers[lot.item] ?? 0) + lot.n;
    }
    for (const [item, n] of Object.entries(row.takings.items)) leftovers[item] = (leftovers[item] ?? 0) + n;
    const unsold = row.lots.filter((lot) => lot.mon !== undefined && lot.n > 0).map((lot) => lot._full);
    const money = row.takings.money;
    const service = this;
    const receipt = transact(store, session, {
      key: "stall:close:" + request.rev, fingerprint: JSON.stringify([row.id, leftovers, unsold.map((mon) => mon.uid), money]),
      rev: request.rev, why: "a stall", decide(data) {
        if (!object(data?.progress) || !count(data.progress.money, 0, Number.MAX_SAFE_INTEGER)) fail("moved", "存档未准备好。");
        const placed = unsold.map((mon) => service.returnMon(data, mon));
        data.progress.money += money;
        return { delta: { money, items: {}, ...(placed.length ? { give: placed, toBox: true } : {}) }, reply: null };
      },
    });
    this.write(this.rows.filter((entry) => entry.id !== row.id));
    // Leftover stock cannot be forced into the bag, so it arrives by mail.
    if (Object.keys(leftovers).length) {
      this.manager.mail?.deliver({ account, char, from: "your stall", subject: "Your stall's stock",
        items: leftovers, key: "stall:" + row.id });
    }
    return { reply: receipt.reply, packet: { ...receipt.entry, quiet: true }, row };
  }
}

function items_() { return items; }
function manager_sweep(service, error) { try { service.manager.log("stall sweep skipped: " + (error.message || error)); } catch {} }