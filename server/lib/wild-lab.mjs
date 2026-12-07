import fs from "node:fs";
import path from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import { X_ as individualDefaults } from "../../site/assets/names-zzNKPH-T.js";
import { evaluateWildStrike, wildMaxHp, rollWildStatus } from "./wild-strikes.mjs";
import { BALL_COMMAND, CAPTURE_COOLDOWN, settleWildBall, validCaptureId, noteWildEngagement } from "./wild-capture.mjs";
import { ActionError } from "./settlement.mjs";
import { isCaptureMode } from "../../site/__local/wild-rules.mjs";
import { readOutbreakCalendar } from "./world-events.mjs";
import { WildRespawnJournal } from "./wild-respawn-journal.mjs";
import { defeatRewardOf, settleWildDefeat } from "./wild-reward.mjs";

const dex = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8")).species;
const habitats = new Map(dex.map((mon) => [mon.n, new Set((mon.spawns ?? []).map((row) => row.region))]));
const CLAIM_RANGE = 8;
const RELEASE_RANGE = 18;
const CONFIG_LIMIT = 16384;
const OUTBREAK_POLL_MS = 500;
// The mirrored simulation uses Cle=90 at 60 Hz and U5=1/32. Its ordinary
// burn/poison ticks stop at 1 HP. This preview does not simulate abilities.
const STATUS_TICK_MS = 1500;
export function wildStatusDamage(status, hp, maxHp) {
  return status === "BRN" || status === "PSN" ? Math.max(0, Math.min(hp - 1, maxHp / 32)) : 0;
}
const point = (n) => Number.isFinite(n) && n >= 0 && n <= 32768;

function readConfig(dir) {
  let text;
  const file = path.join(dir, "wild-lab.json");
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > CONFIG_LIMIT) throw new Error("wild-lab.json must be a file of at most 16 KiB");
    text = fs.readFileSync(file, "utf8");
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const cfg = JSON.parse(text.replace(/^\uFEFF/, ""));
  const valid = cfg && typeof cfg.region === "string" && /^world:[a-z0-9-]{1,55}$/.test(cfg.region) &&
    Number.isSafeInteger(cfg.channel) && cfg.channel >= 2 && cfg.channel <= 999 && Array.isArray(cfg.points) &&
    cfg.points.length > 0 && cfg.points.length <= 32;
  if (!valid) throw new Error("wild-lab.json requires world region, a reserved channel (2–999), and 1–32 points");
  const leaseMs = cfg.leaseMs ?? 15000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 500 || leaseMs > 60000) throw new Error("wild lab leaseMs must be 500–60000");
  const battleMode = cfg.battleMode ?? "off";
  const respawnMs = cfg.respawnMs ?? 10000;
  const statusEffects = cfg.statusEffects ?? false;
  const statusTicks = cfg.statusTicks ?? false;
  const specialBalls = cfg.specialBalls ?? false;
  const persistRespawn = cfg.persistRespawn ?? false;
  if (typeof persistRespawn !== "boolean" || (persistRespawn && battleMode === "off")) {
    throw new Error("wild lab persistRespawn requires a battle mode");
  }
  if (typeof specialBalls !== "boolean" || (specialBalls && !isCaptureMode(battleMode))) {
    throw new Error("wild lab specialBalls requires a capture mode");
  }
  if (typeof statusEffects !== "boolean" || (statusEffects && battleMode !== "typed-v1")) {
    throw new Error("wild lab statusEffects requires typed-v1");
  }
  if (typeof statusTicks !== "boolean" || (statusTicks && !statusEffects)) {
    throw new Error("wild lab statusTicks requires statusEffects");
  }
  if (!["off", "strike-v1", "capture-v1", "typed-v1"].includes(battleMode)) throw new Error("invalid wild lab battleMode");
  if (!Number.isSafeInteger(respawnMs) || respawnMs < 500 || respawnMs > 300000) throw new Error("wild lab respawnMs must be 500–300000");
  const region = cfg.region.slice(6);
  const spots = new Set(), rewards = new Map();
  const records = cfg.points.map((row, i) => {
    if (!row || !Number.isSafeInteger(row.national) || !habitats.get(row.national)?.has(region) ||
        !Number.isSafeInteger(row.level) || row.level < 1 || row.level > 100 || !point(row.x) || !point(row.z)) {
      throw new Error("invalid wild-lab point #" + (i + 1) + " (coordinates, level, or habitat)");
    }
    if (row.outbreak !== undefined && (typeof row.outbreak !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(row.outbreak))) {
      throw new Error("invalid wild-lab point outbreak #" + (i + 1));
    }
    const key = row.x + ":" + row.z;
    if (spots.has(key)) throw new Error("duplicate wild-lab coordinates at point #" + (i + 1));
    spots.add(key);
    if (row.defeatReward !== undefined) {
      if (!persistRespawn) throw new Error("wild-lab defeatReward requires persistRespawn");
      rewards.set(i + 1, defeatRewardOf(row.defeatReward));
    }
    return Object.freeze({
      ...individualDefaults, grades: individualDefaults.grades.slice(),
      id: i + 1, national: row.national, level: row.level, x: row.x, z: row.z,
      seed: randomInt(1, 2 ** 31), facing: 0, anim: 0, hp: 1, by: 0,
      ...(row.outbreak ? { labOutbreak: row.outbreak } : {}),
    });
  });
  return { region: cfg.region, channel: cfg.channel, records, leaseMs, battleMode, respawnMs, statusEffects, statusTicks, specialBalls, persistRespawn, rewards };
}

export class WildLab {
  constructor(dir, channels, store) {
    this.channels = channels;
    this.config = readConfig(dir);
    this.points = new Map((this.config?.records ?? []).map((row) => [row.id, row]));
    this.leases = new Map();
    this.owners = new Map();
    this.defeated = new Map();
    this.startedAt = Date.now();
    this.eventPoints = [...this.points.values()].filter((record) => record.labOutbreak);
    this.outbreakWindows = new Map();
    this.activeOutbreaks = new Map();
    this.outbreakError = "";
    if (this.eventPoints.length) {
      const refresh = () => {
        try {
          this.outbreakWindows = new Map(readOutbreakCalendar(dir).map((event) => [event.id, event]));
          this.outbreakError = "";
        } catch (error) {
          this.outbreakWindows.clear();
          if (error.message !== this.outbreakError) this.channels.log?.("wild outbreaks inactive: " + error.message);
          this.outbreakError = error.message;
        }
        this.syncOutbreaks();
      };
      refresh();
      const poll = setInterval(refresh, OUTBREAK_POLL_MS);
      poll.unref();
    }
    if (this.config?.persistRespawn) {
      this.respawnJournal = new WildRespawnJournal(dir, store);
      for (const record of this.points.values()) {
        if (!this.inWindow(record)) continue;
        const until = this.respawnJournal.restoreUntil(record.id, this.respawnKey(record));
        if (until !== undefined) this.scheduleRespawn(record, until);
      }
    }
  }

  activeWindow(record, now) {
    const event = this.outbreakWindows.get(record.labOutbreak);
    return event?.species === record.national && event.starts <= now && now < event.ends ? event : undefined;
  }

  inWindow(record, now = Date.now()) {
    return !record.labOutbreak || !!this.activeWindow(record, now);
  }

  syncOutbreaks() {
    if (!this.eventPoints.length) return;
    const now = Date.now(), add = [], out = [];
    for (const template of this.eventPoints) {
      const { id } = template;
      const previous = this.activeOutbreaks.get(id);
      const starts = this.activeWindow(template, now)?.starts;
      // Extending an occurrence keeps its own leases. A distinct start is a
      // new occurrence, even if both time windows contain the edit time.
      if (starts === previous) continue;
      if (previous !== undefined) {
        this.activeOutbreaks.delete(id);
        const lease = this.leases.get(id);
        if (lease) this.release(lease.owner, starts === undefined ? "outbreak-ended" : "outbreak-replaced", true, false);
        clearTimeout(this.defeated.get(id));
        this.defeated.delete(id);
        out.push(id);
      }
      if (starts !== undefined) {
        const priorSeed = this.points.get(id).seed;
        let seed;
        do seed = randomInt(1, 2 ** 31); while (seed === priorSeed);
        const record = Object.freeze({ ...template, seed });
        this.points.set(id, record);
        this.activeOutbreaks.set(id, starts);
        add.push(record);
      }
    }
    // Native consumers process add before out within one wd payload.
    if (out.length) this.broadcast({ out });
    if (add.length) this.broadcast({ add });
  }

  capability() {
    const cfg = this.config;
    return cfg ? { enabled: true, region: cfg.region, channel: cfg.channel, mode: cfg.battleMode,
      ...(cfg.statusEffects ? { statusEffects: true } : {}), ...(cfg.statusTicks ? { statusTicks: true } : {}), ...(cfg.specialBalls ? { specialBalls: true } : {}), ...(this.eventPoints.length ? { outbreakPoints: true } : {}), ...(cfg.persistRespawn ? { persistRespawn: true } : {}), ...(cfg.rewards.size ? { defeatRewards: true } : {}) } : { enabled: false };
  }

  reserved(region, n) { return this.config?.region === region && this.config.channel === n; }

  admit(session) {
    if (!this.reserved(session.region, session.channel)) return true;
    if (session.url.searchParams.get("wildlab") !== "1" || session.event || session.seam || session.watch) {
      session.conn.close(1008, "experimental wild channel");
      return false;
    }
    session.wildLab = true;
    return true;
  }

  inMap(session) { return session.wildLab === true && session.place === this.config.region; }

  snapshot(session) {
    if (!session.wildLab) return;
    this.syncOutbreaks();
    session.send({ t: "wilds", list: this.inMap(session) ? [...this.points.values()]
      .filter((row) => this.inWindow(row) && !this.defeated.has(row.id)).map((record) => ({
      ...record, by: this.leases.get(record.id)?.owner.you ?? 0, hp: this.health(record),
      ...(this.config.statusEffects ? { labStatus: this.leases.get(record.id)?.status ?? null } : {}),
    })) : [] });
  }

  health(record) {
    const lease = this.leases.get(record.id);
    return lease ? Math.max(0.001, Math.round(lease.hp / lease.maxHp * 1000) / 1000) : 1;
  }

  broadcast(packet) {
    const { region, channel } = this.config;
    const group = this.channels.channels.get(this.channels.key(region, channel));
    if (group) this.channels.broadcast(group, { t: "wd", ...packet }, 0, region);
  }

  emit(record, owner) {
    this.broadcast({ s: [[record.id, record.x, record.z, record.facing, record.anim, owner, 0, 0, this.health(record)]],
      ...(this.config.statusEffects ? { labStatus: [[record.id, this.leases.get(record.id)?.status ?? null]] } : {}) });
  }

  scheduleStatusTick(lease) {
    if (!this.config.statusTicks || lease.tickTimer || wildStatusDamage(lease.status, lease.hp, lease.maxHp) === 0) return;
    if (Date.now() + STATUS_TICK_MS >= lease.until) return;
    lease.tickTimer = setTimeout(() => {
      lease.tickTimer = undefined;
      const { record, owner } = lease;
      if (this.owners.get(owner) !== lease || this.leases.get(record.id) !== lease) return;
      if (!this.inWindow(record)) return this.syncOutbreaks();
      if (Date.now() >= lease.until) return this.release(owner, "expired");
      if (!owner.joined || !owner.shown || !this.inMap(owner) || this.distance(owner, record) > RELEASE_RANGE) {
        return this.release(owner, "far");
      }
      const damage = wildStatusDamage(lease.status, lease.hp, lease.maxHp);
      if (!damage) return;
      lease.hp -= damage;
      this.emit(record, owner.you);
      this.scheduleStatusTick(lease);
    }, STATUS_TICK_MS);
    lease.tickTimer.unref();
  }

  respawnKey(record) {
    return JSON.stringify([this.config.region, this.config.channel, record.national, record.level, record.x, record.z,
      record.labOutbreak ?? null, this.activeOutbreaks.get(record.id) ?? null]);
  }

  prepareRespawn(session, record, receipt) {
    const until = Date.now() + this.config.respawnMs;
    if (!this.respawnJournal) return until;
    const pending = receipt ? { accountId: session.account.id, charId: session.charId, ...receipt } : undefined;
    try {
      return this.respawnJournal.prepare(record.id, this.respawnKey(record), until, pending);
    } catch (error) {
      this.channels.log?.("wild respawn write failed: " + error.message);
      throw new ActionError("respawn", "Could not save the wild respawn delay; retry later");
    }
  }

  scheduleRespawn(record, until) {
    const remaining = Math.max(0, until - Date.now());
    const pending = setTimeout(() => {
      if (this.defeated.get(record.id) !== pending) return;
      this.defeated.delete(record.id);
      if (this.points.get(record.id) === record && this.inWindow(record)) this.broadcast({ add: [record] });
    }, remaining);
    pending.unref();
    this.defeated.set(record.id, pending);
  }

  retire(session, lease, reason = "defeated", until = Date.now() + this.config.respawnMs) {
    const { record } = lease;
    clearTimeout(lease.timer);
    clearTimeout(lease.tickTimer);
    this.leases.delete(record.id);
    this.owners.delete(session);
    session.send({ t: "wild", op: "lost", id: record.id, why: reason });
    if (this.respawnJournal) {
      try { this.respawnJournal.commit(record.id, until); }
      catch (error) { this.channels.log?.("wild respawn pending recovery: " + error.message); }
    }
    this.scheduleRespawn(record, until);
    this.broadcast({ ...(reason === "defeated" ? { ko: [[record.id, 0, 0]] } : {}), out: [record.id] });
  }

  commands(session, msg) {
    if (!session.wildLab || this.config.battleMode === "off") return;
    if (!Array.isArray(msg.c) || !msg.c.length || msg.c.length > 16) return;
    const seen = (session.wildStrikeSeq ??= { latest: 0, receipts: new Map() });
    const ack = (seq, why, capture, strike, reward) => {
      if (reward) session.send({ t: "settled", ...reward.entry, quiet: true });
      if (capture) session.send({ t: "settled", ...capture.entry, ...(capture.reply.caught ? {} : { quiet: true }) });
      session.send({ t: "y", k: Math.floor((Date.now() - this.startedAt) * 0.06), a: seq,
        ...(why ? { n: [[seq, why]] } : {}), ...(capture ? { labCapture: capture.reply } : {}),
        ...(strike ? { labStrike: strike } : {}), ...(reward ? { labReward: reward.reply } : {}) });
    };
    for (const [i, command] of msg.c.entries()) {
      const seq = Array.isArray(command) && command[0];
      if (!Number.isSafeInteger(seq) || seq < 1 || seq > 0x7fffffff) continue;
      this.syncOutbreaks();
      const ball = Array.isArray(command) && command[2] === BALL_COMMAND;
      const rid = msg.rid;
      const uid = Array.isArray(msg.u) ? msg.u[i] : undefined;
      const numeric = Array.isArray(command) && command.every(Number.isSafeInteger);
      const canFingerprint = ball ? numeric && command.length === 9 &&
        (rid === undefined || (msg.c.length === 1 && validCaptureId(rid))) : numeric && command.length === 8 &&
        typeof uid === "string" && uid.length <= 80 && rid === undefined;
      const fingerprint = canFingerprint ? JSON.stringify([command, ball ? rid ?? null : uid]) : "invalid";
      const old = seen.receipts.get(seq);
      if (old) {
        if (old.fingerprint === fingerprint) ack(seq, old.why, old.capture, old.strike, old.reward);
        else ack(seq, "Conflicting replay");
        continue;
      }
      if (seq <= seen.latest) { ack(seq, "Stale command"); continue; }
      seen.latest = seq;
      const done = (why = "", capture, strike, reward) => {
        if (seen.receipts.size >= 64) seen.receipts.delete(seen.receipts.keys().next().value);
        seen.receipts.set(seq, { fingerprint, why, capture, strike, reward });
        ack(seq, why, capture, strike, reward);
      };
      if (ball) {
        if (!isCaptureMode(this.config.battleMode) || !canFingerprint) { done("Unsupported capture command"); continue; }
        const lease = this.owners.get(session);
        try {
          const result = settleWildBall(session, command, rid, lease, undefined, this.config.specialBalls,
            this.respawnJournal ? (receipt) => this.prepareRespawn(session, lease.record, receipt) : undefined);
          done("", result.receipt);
          if (!result.replay) {
            session.wildNextCapture = Date.now() + CAPTURE_COOLDOWN;
            if (result.receipt.reply.caught) this.retire(session, lease, "captured", result.respawnUntil);
          }
        } catch (error) {
          if (!(error instanceof ActionError)) session.ctx.log("wild capture: " + error.message);
          done(error instanceof ActionError ? error.message : "Capture settlement failed");
        }
        continue;
      }
      const now = Date.now(), lease = this.owners.get(session);
      if (fingerprint === "invalid") { done("Unsupported fight command"); continue; }
      if (!lease || !session.shown || !this.inMap(session) || lease.until <= now) { done("Claim this wild Pokémon first"); continue; }
      if (now < (session.wildNextStrike ?? 0)) { done("Move is cooling down"); continue; }
      const save = session.ctx.store.readSave(session.account, session.charId, "MAIN");
      const typed = this.config.battleMode === "typed-v1";
      const move = evaluateWildStrike(command, uid, save, lease, this.distance(session, lease.record), typed);
      if (move.error) { done(move.error); continue; }
      const oldHp = lease.hp, remainingHp = Math.max(0, oldHp - move.damage);
      let until, reward;
      if (remainingHp === 0 && this.respawnJournal) {
        try {
          const prize = this.config.rewards.get(lease.record.id);
          if (prize) {
            ({ receipt: reward, until } = settleWildDefeat(session, save, lease.record, lease, prize,
              (pending) => this.prepareRespawn(session, lease.record, pending)));
          } else until = this.prepareRespawn(session, lease.record);
        } catch (error) {
          if (!(error instanceof ActionError)) session.ctx.log("wild defeat: " + error.message);
          done(error instanceof ActionError ? error.message : "Defeat settlement failed");
          continue;
        }
      }
      session.wildNextStrike = now + move.cooldown;
      lease.hp = remainingHp;
      if (this.config.specialBalls && lease.hp < oldHp) noteWildEngagement(lease, now);
      if (this.config.statusEffects && !lease.status && lease.hp > 0 && lease.hp !== oldHp) {
        lease.status = rollWildStatus(move.move, lease.record.national);
        if (lease.status) this.scheduleStatusTick(lease);
      }
      done("", undefined, typed ? { target: lease.record.id, move: move.move, multiplier: move.multiplier,
        damage: oldHp - lease.hp, hp: lease.hp, maxHp: lease.maxHp,
        ...(this.config.statusEffects ? { status: lease.status ?? null } : {}) } : undefined, reward);
      if (lease.hp === 0) this.retire(session, lease, "defeated", until);
      else if (lease.hp !== oldHp) this.emit(lease.record, session.you);
    }
  }

  release(session, why = "released", notify = true, paint = true) {
    const lease = this.owners.get(session);
    if (!lease) return;
    clearTimeout(lease.timer);
    clearTimeout(lease.tickTimer);
    this.owners.delete(session);
    this.leases.delete(lease.record.id);
    if (notify && session.joined && this.inMap(session)) session.send({ t: "wild", op: "lost", id: lease.record.id, why });
    if (paint && this.inWindow(lease.record)) this.emit(lease.record, 0);
  }

  notePosition(session) {
    const lease = this.owners.get(session);
    if (lease && (!this.inMap(session) || this.distance(session, lease.record) > RELEASE_RANGE)) this.release(session, "far");
  }

  distance(session, row) {
    const r = Math.hypot(session.a?.[0] - row.x, session.a?.[1] - row.z);
    return Number.isFinite(r) ? r : Infinity;
  }

  handle(session, msg) {
    if (!session.wildLab || !Number.isSafeInteger(msg.id)) return;
    this.syncOutbreaks();
    const record = this.points.get(msg.id);
    const now = Date.now();
    const previous = this.owners.get(session);
    if (previous?.until <= now) this.release(session, "expired");
    const occupied = this.leases.get(msg.id);
    if (occupied?.until <= now) this.release(occupied.owner, "expired");
    const held = this.owners.get(session);
    const no = (why) => session.send({ t: "wild", op: "no", id: msg.id, why });
    if (msg.op === "end") {
      if (held?.record !== record || !record) return no("owner");
      if (msg.why !== "released") return no("lab"); // outcomes are not authoritative in the preview
      return this.release(session);
    }
    if (msg.op !== "claim") {
      if (msg.op === "ball" || msg.op === "swing") no("lab");
      return; // movement, damage and all capture grants are deliberately untouched
    }
    if (!record || !this.inWindow(record) || this.defeated.has(record.id) || !this.inMap(session) || !session.shown) return no("site");
    if (held?.record === record) {
      session.send({ t: "wild", op: "claimed", id: record.id, hp: this.health(record) });
      return; // retry doesn't extend the lease
    }
    if (this.distance(session, record) > CLAIM_RANGE) return no("far");
    if (this.leases.has(record.id)) return no("taken");
    if (held) return no("busy");
    const maxHp = wildMaxHp(record);
    const lease = { id: randomUUID(), record, owner: session, hp: maxHp, maxHp, until: now + this.config.leaseMs,
      timer: setTimeout(() => this.release(session, "expired"), this.config.leaseMs) };
    lease.timer.unref();
    this.leases.set(record.id, lease);
    this.owners.set(session, lease);
    session.send({ t: "wild", op: "claimed", id: record.id, hp: record.hp });
    this.emit(record, session.you);
  }
}
