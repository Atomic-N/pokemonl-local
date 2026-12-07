import fs from "node:fs";
import path from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import { Ir as caveMap, Nr as decodeSite, Br as treeId, Lr as rockId, zr as smashId, Dr as canWork } from "../../site/assets/names-zzNKPH-T.js";
import { i as mapData } from "../../site/assets/data-IuizoiZd.js";
import { ActionError, transact } from "./settlement.mjs";
import { gradeGatheredFossil, reviveFossil } from "./fossils.mjs";

const staticSites = caveMap(mapData);
const worldPlaces = new Set(fs.readdirSync(new URL("../../site/assets/", import.meta.url))
  .map((name) => /^world-([a-z0-9-]+)\.spec-[^.]+\.json$/.exec(name)?.[1])
  .filter(Boolean).map((name) => "world:" + name));
const COOLDOWN = { chop: 300000, dig: 360000, quarry: 360000, excavate: 360000, smash: 360000 };
const HITS = { chop: 5, dig: 4, quarry: 4, excavate: 5, smash: 1 };
const LOOT = {
  chop: [["log", 1, 2, 55], ["charcoal", 1, 1, 4], ["silverPowder", 1, 1, 1]],
  quarry: [["hardStone", 1, 1, 20], ["stardust", 1, 1, 12], ["redShard", 1, 1, 8], ["blueShard", 1, 1, 8], ["greenShard", 1, 1, 8], ["yellowShard", 1, 1, 8], ["pearl", 1, 1, 5], ["nugget", 1, 1, 2]],
  dig: [["hardStone", 1, 2, 25], ["stardust", 1, 2, 15], ["redShard", 1, 1, 8], ["blueShard", 1, 1, 8], ["pearl", 1, 1, 8], ["nugget", 1, 1, 5], ["helixFossil", 1, 1, 2], ["domeFossil", 1, 1, 2], ["oldAmber", 1, 1, 2], ["rootFossil", 1, 1, 1], ["clawFossil", 1, 1, 1], ["skullFossil", 1, 1, 1], ["armorFossil", 1, 1, 1]],
};

function findSite(place, id) {
  if (typeof id !== "string" || !/^[a-z0-9-]{1,24}$/.test(id)) return null;
  const authored = staticSites.get(place)?.find((site) => site.id === id);
  if (authored) return { ...authored, kind: "dig" };
  if (!worldPlaces.has(place)) return null;
  const site = decodeSite(place, id);
  if (!site) return null;
  const { x, z, kind } = site;
  const canonical = kind === "chop" ? treeId(x, z) : kind === "smash" ? smashId(x, z) : rockId(x, z, kind === "excavate");
  return id === canonical ? site : null;
}

function eligible(session, site, data) {
  const party = Array.isArray(data?.party) ? data.party.filter((mon) => mon && mon.hp !== 0 && mon.egg === undefined) : [];
  const knows = (mon, move) => Array.isArray(mon.moves) && mon.moves.includes(move);
  if (site.kind === "dig") return party.some((mon) => knows(mon, 91));
  const active = new Set([Array.isArray(session.m) ? session.m[0] : undefined]);
  for (const row of Array.isArray(session.outs) ? session.outs : []) {
    if (Array.isArray(row)) active.add(row[1]);
  }
  return party.some((mon) => Number.isInteger(mon.national) && active.has(mon.national) &&
    (site.kind === "smash" ? knows(mon, 249) : canWork(site.kind, mon.national)));
}

function roll(kind) {
  const table = LOOT[kind] ?? (kind === "excavate" ? LOOT.dig : LOOT.quarry);
  let at = randomInt(table.reduce((n, row) => n + row[3], 0));
  for (const [item, lo, hi, weight] of table) {
    if (at < weight) return { item, n: randomInt(lo, hi + 1) };
    at -= weight;
  }
}

export class GatheringService {
  constructor(store, channels, log, clock = Date.now) {
    this.store = store;
    this.channels = channels;
    this.log = log;
    this.clock = clock;
    this.file = path.join(store.dir, "gathering.json");
    this.lease = new Map();
    this.byOwner = new Map();
    this.cooldowns = new Map();
    this.restore();
  }

  scope(session) { return JSON.stringify([session.region, session.channel, session.place]); }
  key(scope, id) { return JSON.stringify([scope, id]); }

  restore() {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (!Array.isArray(rows)) throw new Error("Invalid gathering state");
    const accounts = new Map(Object.values(this.store.accounts.users).map((a) => [a.id, a]));
    let changed = false;
    for (const row of rows) {
      if (!row || typeof row.scope !== "string" || typeof row.id !== "string" || !Number.isSafeInteger(row.until)) {
        throw new Error("Invalid gathering cooldown");
      }
      if (row.until <= this.clock()) { changed = true; continue; }
      if (row.pending) {
        const { accountId, charId, key } = row.pending;
        if (!/^[0-9a-f]{12}$/.test(charId) || typeof key !== "string") throw new Error("Invalid gathering journal");
        const account = accounts.get(accountId);
        const saved = account && this.store.readSave(account, charId, "MAIN");
        changed = true;
        if (!saved?.authority?.receipts?.some((receipt) => receipt.key === key && receipt.fingerprint === this.key(row.scope, row.id))) continue;
        delete row.pending;
      }
      this.cooldowns.set(this.key(row.scope, row.id), row);
    }
    if (changed) this.persist();
  }

  persist() {
    const now = this.clock();
    for (const [key, row] of this.cooldowns) if (row.until <= now) this.cooldowns.delete(key);
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...this.cooldowns.values()]), { flush: true });
    fs.renameSync(tmp, this.file);
  }

  emit(session, msg) {
    const channel = this.channels.channels.get(this.channels.key(session.region, session.channel));
    if (channel) this.channels.broadcast(channel, { t: "dig", ...msg }, 0, session.place);
  }

  snapshot(session) {
    const scope = this.scope(session), now = this.clock(), list = [];
    for (const row of this.cooldowns.values()) {
      if (row.scope === scope && row.until > now) list.push([row.id, row.until - now, 0]);
    }
    for (const job of this.lease.values()) {
      if (job.scope === scope) list.push([job.site.id, 0, job.owner.you]);
    }
    session.send({ t: "dig", op: "sites", place: session.place, list });
  }

  release(session, id, broadcast = true) {
    const job = this.byOwner.get(session);
    if (!job || (id !== undefined && job.site.id !== id)) return;
    clearTimeout(job.timer);
    this.byOwner.delete(session);
    this.lease.delete(job.key);
    if (broadcast) this.emit(session, { op: "site", s: [job.site.id, 0, 0] });
  }

  no(session, id, why, text) { session.send({ t: "dig", op: "no", ...(typeof id === "string" && id.length <= 24 ? { id } : {}), why, text }); }

  handle(session, msg) {
    if (msg.op === "sites") return this.snapshot(session);
    if (msg.op === "stop") { if (typeof msg.id === "string") this.release(session, msg.id); return; }
    if (msg.op === "revive") return reviveFossil(session, msg);
    if (!["start", "hit", "smash"].includes(msg.op)) return this.no(session, msg.id, "local", "该采集操作暂未接入。");
    const site = findSite(session.place, msg.id);
    if (!site || (msg.op === "smash") !== (site.kind === "smash")) return this.no(session, msg.id, "site", "这里没有对应的采集点。");
    const scope = this.scope(session), key = this.key(scope, site.id), now = this.clock();
    const job = this.lease.get(key);
    if (this.cooldowns.get(key)?.until > now) return this.no(session, site.id, "gone", "采集点还在冷却中。");
    if (job && job.owner !== session) return this.no(session, site.id, "busy", "另一名玩家正在采集这里。");
    const distance = Math.hypot(session.a?.[0] - site.x, session.a?.[1] - site.z);
    if (!Number.isFinite(distance) || distance > 4) {
      this.release(session, site.id);
      return this.no(session, site.id, "far", "请靠近采集点。");
    }
    const saved = this.store.readSave(session.account, session.charId, "MAIN");
    if (!saved || !eligible(session, site, saved.data)) {
      this.release(session, site.id);
      return this.no(session, site.id, site.kind === "dig" ? "digger" : "worker", "请先保存，并让能完成这项采集的宝可梦上场。");
    }
    if (msg.op === "hit") {
      if (!job) return this.no(session, site.id, "gone", "请先开始采集。");
      if (now < job.nextHit) return;
      job.nextHit = now + 350;
      this.hit(session, job, saved);
      return;
    }
    if (job) return;
    this.release(session);
    const lease = { owner: session, scope, key, site, hits: 0, nextHit: now + 350, timer: null };
    this.byOwner.set(session, lease);
    this.lease.set(key, lease);
    this.emit(session, { op: "site", s: [site.id, 0, session.you], name: session.character.name });
    if (msg.op === "smash") return this.hit(session, lease, saved);
    lease.timer = setTimeout(() => this.release(session, site.id), 30000);
    lease.timer.unref();
  }

  hit(session, job, saved) {
    const { site } = job;
    job.hits++;
    const of = HITS[site.kind];
    this.emit(session, { op: "hit", id: site.id, n: job.hits, of, by: session.you });
    if (job.hits < of) return;
    const action = "gather:" + randomUUID();
    const row = {
      scope: job.scope, id: site.id, until: this.clock() + COOLDOWN[site.kind],
      pending: { accountId: session.account.id, charId: session.charId, key: action },
    };
    const { item: baseItem, n } = roll(site.kind);
    const item = gradeGatheredFossil(baseItem, site.depth || (site.kind === "excavate" ? 0.55 : 0));
    let receipt;
    try {
      this.cooldowns.set(job.key, row);
      this.persist();
      receipt = transact(this.store, session, {
        key: action, fingerprint: job.key, rev: saved.rev, why: site.kind === "chop" ? "the tree" : "the rock",
        decide(data) {
          if (!data?.bag || typeof data.bag !== "object" || Array.isArray(data.bag)) throw new ActionError("item", "背包尚未准备好。");
          const have = Object.hasOwn(data.bag, item) ? data.bag[item] : 0;
          if (!Number.isSafeInteger(have) || have < 0 || !Number.isSafeInteger(have + n)) throw new ActionError("item", "背包数量无效。");
          data.bag[item] = have + n;
          return { delta: { items: { [item]: n } }, reply: { item, n } };
        },
      });
    } catch (error) {
      this.cooldowns.delete(job.key);
      try { this.persist(); } catch (e) { this.log("gathering journal cleanup: " + e.message); }
      this.release(session, site.id);
      if (!(error instanceof ActionError)) this.log("gathering: " + error.message);
      return this.no(session, site.id, "local", "本次采集没有结算，请重试。");
    }
    delete row.pending;
    try { this.persist(); } catch (error) { this.log("gathering journal needs recovery: " + error.message); }
    this.release(session, site.id, false);
    this.emit(session, { op: "site", s: [site.id, Math.max(1, row.until - this.clock()), 0] });
    session.send({ t: "settled", ...receipt.entry, quiet: true });
    session.send({ t: "dig", op: "found", id: site.id, item, n });
  }
}
