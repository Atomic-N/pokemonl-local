import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActionError, transact } from "./settlement.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const items = new Map(wiki.items.map((row) => [row.id, row]));
const MAX_FILE = 2 * 1024 * 1024;
const MAX_PILES = 120;
const LOOT_MS = Number(process.env.LOOT_MS ?? 10 * 60 * 1000);
const OWN_MS = Number(process.env.LOOT_OWN_MS ?? 30 * 1000);
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const place = (v) => typeof v === "string" && /^world:[a-z0-9-]{1,55}$/.test(v);
const fail = (why, text) => { throw new ActionError(why, text); };

/*
 * Bags dropped on the ground. A drop is the client's own committed state, so
 * the server only records where the pile lies; a claim is a server-side
 * transaction that pays the claimer exactly once.
 */
export class LootService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "loot.json");
    this.piles = new Map();
    this.locked = false;
    try {
      const stat = fs.statSync(this.file);
      if (!stat.isFile() || stat.size > MAX_FILE) throw Error("loot file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !object(data.places)) throw Error("loot file format");
      for (const [where, list] of Object.entries(data.places)) {
        if (!place(where) || !Array.isArray(list)) throw Error("invalid loot place");
        this.piles.set(where, list.filter((row) => typeof row?.id === "string" && count(row.at, 0, Number.MAX_SAFE_INTEGER)));
      }
    } catch (error) {
      if (error.code !== "ENOENT") { this.locked = true; manager.log("loot disabled: " + error.message); }
    }
  }

  ensure() { if (this.locked) fail("storage", "地上的包裹存档暂不可用。"); }

  write() {
    const places = {};
    for (const [where, list] of this.piles) if (list.length) places[where] = list;
    const text = JSON.stringify({ version: 1, places });
    if (Buffer.byteLength(text) > MAX_FILE) fail("full", "地上的包裹太多，请稍后再丢。");
    fs.writeFileSync(this.file + ".tmp", text, { flush: true });
    fs.renameSync(this.file + ".tmp", this.file);
  }

  view(row) {
    return { id: row.id, x: row.x, z: row.z, money: row.money, items: { ...row.items },
      by: row.by, byName: row.byName, from: row.from, at: row.at };
  }

  listing(where) {
    if (!place(where)) return [];
    this.sweep();
    return (this.piles.get(where) ?? []).map((row) => this.view(row));
  }

  sweep(now = Date.now()) {
    let changed = false;
    for (const [where, list] of this.piles) {
      const kept = list.filter((row) => row.at + LOOT_MS > now);
      if (kept.length !== list.length) { changed = true; this.piles.set(where, kept); }
    }
    if (changed) this.write();
  }

  tell(session, where = session.place) {
    session.send({ t: "piles", place: where, list: this.listing(where) });
  }

  room(where) {
    const out = [];
    for (const row of this.manager.parties.live.values()) {
      if (row?.place === where && row.shown) out.push(row);
    }
    return out;
  }

  drop(session, msg) {
    this.ensure();
    if (!place(session.place) || !session.shown) fail("place", "只能在户外地图丢下背包。");
    const money = count(msg.money, 0, 100000000) ? msg.money : 0;
    if (msg.money !== undefined && !count(msg.money, 0, 100000000)) fail("money", "金额无效。");
    if (!object(msg.items ?? {})) fail("items", "物品格式无效。");
    const give = {};
    let total = 0;
    for (const [id, n] of Object.entries(msg.items ?? {})) {
      const item = items.get(id);
      if (!item || item.pocket === "key") fail("items", "这个道具不能丢在地上。");
      if (!count(n, 1, 999)) fail("items", "数量无效。");
      give[id] = n; total += n;
    }
    if (!money && !total) fail("empty", "背包里没有可丢下的东西。");
    if (!Number.isFinite(msg.x) || !Number.isFinite(msg.z)) fail("place", "位置无效。");
    const list = this.piles.get(session.place) ?? [];
    if (list.length >= MAX_PILES) fail("full", "这张地图上的包裹已经很多了。");
    const row = { id: randomUUID(), x: Number(msg.x), z: Number(msg.z), money, items: give,
      by: session.account.id, byName: session.character.name, from: session.character.name, at: Date.now() };
    this.piles.set(session.place, [...list, row]);
    this.write();
    for (const peer of this.room(session.place)) this.tell(peer);
    session.send({ t: "settled", id: row.id, why: "a dropped bag", delta: {}, rev: msg.rev });
    return row;
  }

  claim(session, msg) {
    this.ensure();
    if (!place(session.place) || !session.shown) fail("place", "只能在户外地图拾取。");
    if (typeof msg.id !== "string") fail("loot", "包裹编号无效。");
    const list = this.piles.get(session.place) ?? [];
    const row = list.find((entry) => entry.id === msg.id);
    if (!row) fail("loot", "这个包裹已经不在了。");
    const mine = row.by === session.account.id;
    if (!mine && row.at + OWN_MS > Date.now()) fail("owner", "这个包裹还归丢下它的人一会儿。");
    const money = row.money, give = { ...row.items };
    const receipt = transact(this.store, session, {
      key: "loot:" + row.id, fingerprint: JSON.stringify([row.id, money, give]), rev: msg.rev, why: "a claimed bag",
      decide(data) {
        if (!object(data?.bag) || !object(data?.progress) || !count(data.progress.money, 0, Number.MAX_SAFE_INTEGER)) {
          fail("moved", "存档未准备好。");
        }
        for (const [id, n] of Object.entries(give)) {
          const have = Object.hasOwn(data.bag, id) ? data.bag[id] : 0;
          if (!count(have, 0, 9999)) fail("moved", "背包存档不可用。");
          data.bag[id] = have + n;
        }
        data.progress.money += money;
        return { delta: { money, items: give }, reply: null };
      },
    });
    this.piles.set(session.place, list.filter((entry) => entry.id !== row.id));
    this.write();
    session.send({ t: "settled", ...receipt.entry, quiet: true });
    for (const peer of this.room(session.place)) this.tell(peer);
    return { receipt, row };
  }
}
