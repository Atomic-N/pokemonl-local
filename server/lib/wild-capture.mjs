import fs from "node:fs";
import { randomInt } from "node:crypto";
import { mintMonUid, registerCaught, savedGender } from "./mon-save.mjs";
import { Lp as ballCode, Uv as rollGrades, X_ as defaults, Z_ as natures } from "../../site/assets/names-zzNKPH-T.js";
import { la as freeBoxSlot, ya as fitsParty } from "../../site/assets/src-DwQVvo-u.js";
import { ActionError, transact } from "./settlement.mjs";
import { specialBallOptions } from "../../site/__local/wild-rules.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const species = new Map(wiki.species.map((mon) => [mon.n, mon]));
const supportedBalls = new Set(["pokeBall", "greatBall", "ultraBall", "masterBall"]);
const specialBallIds = new Set(specialBallOptions.map(([, id]) => id));
const balls = new Map(wiki.items.filter((row) => supportedBalls.has(row.id) || specialBallIds.has(row.id)).map((row) => [ballCode(row.id), row]));
const integer = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const fail = (message) => { throw new ActionError("capture", message); };

export const BALL_COMMAND = 10;
export const CAPTURE_COOLDOWN = 1000;
export const validCaptureId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id);

export function validateBall(command, specialBalls = false) {
  // Native yTe.ball: the two signed components are a unit direction, not a
  // world position. The final numeric coordinates field is throw distance.
  if (!Array.isArray(command) || command.length !== 9 || !integer(command[1], 0, 0x7fffffff) ||
      command[2] !== BALL_COMMAND || command[3] !== 0 || !integer(command[4], 1, 255) ||
      !integer(command[5], -1000, 1000) || !integer(command[6], -1000, 1000) ||
      !integer(command[7], 1, 1800) || !integer(command[8], 1, 32)) fail("Unsupported targeted ball command");
  const ball = balls.get(command[4]);
  if (!ball || (!specialBalls && specialBallIds.has(ball.id))) fail("Ball is outside capture preview");
  const dx = command[5] / 1000, dz = command[6] / 1000, reach = command[7] / 100;
  const norm = Math.hypot(dx, dz);
  if (norm < 0.995 || norm > 1.005) fail("Invalid throw direction");
  return { ball, dx, dz, reach, target: command[8] };
}

// Native recent-fight window: 300 frames, advancing a turn every 180 frames
// at 60 Hz. Count only accepted hits that actually took HP in this lease.
export function noteWildEngagement(lease, now) {
  if (!Number.isFinite(lease.lastHitAt) || now - lease.lastHitAt > 5000) lease.fightStartedAt = now;
  lease.lastHitAt = now;
}

export function wildBallMultiplier(ball, record, info, save, lease, now) {
  if (ball.id === "netBall") return info.types.some((type) => type === 6 || type === 11) ? 3 : 1;
  if (ball.id === "nestBall") return Math.max(1, (40 - record.level) / 10);
  if (ball.id === "repeatBall") {
    const caught = save?.data?.progress?.caught;
    return Array.isArray(caught) && caught.includes(record.national) ? 3 : 1;
  }
  if (ball.id === "timerBall") {
    if (!Number.isFinite(lease.lastHitAt) || !Number.isFinite(lease.fightStartedAt) || now - lease.lastHitAt > 5000) return 1;
    const turns = Math.max(0, Math.floor((now - lease.fightStartedAt) / 3000));
    return Math.min(4, 1 + turns / 10);
  }
  return ball.catch;
}

const previewStatuses = new Set(["BRN", "PAR", "PSN"]);
export function previewOdds(row, hp, maxHp, ball, status, multiplier = ball.catch) {
  if (ball.id === "masterBall") return 1;
  // These three native conditions boost the capture value by 1.5. Keep the
  // rest of this preview's simpler calculation and non-master cap unchanged.
  const boost = previewStatuses.has(status) ? 1.5 : 1;
  const ratio = Math.max(0, Math.min(1, hp / maxHp));
  return Math.max(0, Math.min(0.95, row.catch / 255 * ((3 - 2 * ratio) / 3) * multiplier * boost));
}

function caughtMon(record, info, session, ball) {
  const level = record.level;
  const moves = [...new Set((info.learn?.level ?? []).filter(([lv]) => lv <= level).map(([, id]) => id))].slice(-4);
  while (moves.length < 4) moves.push(0);
  const land = info.spawns?.find((row) => row.region === session.region.slice(6))?.land ?? "Kanto";
  return {
    uid: mintMonUid(), national: record.national, level, moves,
    grades: record.grades.slice(), size: record.size, nature: record.nature, shiny: record.shiny, tier: record.tier,
    ...savedGender(info.gender, randomInt(1000000) / 1000000),
    how: "caught", ball: ball.id, rare: 0, friendship: 70,
    met: land.toLowerCase(), metAt: session.region.slice(6), metLv: level, metOn: Date.now(),
  };
}

/* ------------- Snag Balls: the desk takes the creature itself ------------- */
// An NPC snag carries only the dex number (and sometimes a level). Mint the
// individual here with the same shape a wild catch has and hand it over in
// delta.give, so the client puts it into the party (or the PC when full).
export function snagCreature(session, msg) {
  const national = integer(msg.national, 1, 100000) ? msg.national : integer(msg.species, 1, 100000) ? msg.species : 0;
  const info = species.get(national);
  if (!info) throw new ActionError("species", "这个物种的图鉴数据还没载入。");
  const level = Math.max(5, Math.min(100, integer(msg.level, 1, 100) ? msg.level : 20));
  const learned = info.learn?.level ?? [];
  const moves = [...new Set(learned.filter(([lv]) => lv <= level).map(([, id]) => id))].slice(-4);
  while (moves.length < 4) moves.push(0);
  const roll = () => randomInt(0x1000000) / 0x1000000;
  const receipt = transact(session.ctx.store, session, {
    key: "snag:" + session.you + ":" + national + ":" + Date.now() + ":" + randomInt(1e9),
    fingerprint: JSON.stringify([national, level]),
    rev: msg.rev, why: "a snagged creature",
    decide(data) {
      if (!object(data?.progress) || !Array.isArray(data.party) ||
          (data.box !== undefined && !Array.isArray(data.box))) {
        throw new ActionError("moved", "角色存档尚未准备好。");
      }
      const mon = {
        ...defaults, national, level, uid: mintMonUid(), how: "caught", ball: "snagBall",
        grades: rollGrades(info.base, roll, undefined, undefined, 17),
        nature: randomInt(natures.length), ...savedGender(info.gender, roll()),
        friendship: 70, moves, rare: 0,
        met: String(session.region ?? "").replace(/^world:/, ""), metAt: String(session.place ?? ""),
        metLv: level, metOn: Date.now(),
      };
      const toBox = !fitsParty(data.party.length);
      if (toBox) {
        data.box ??= [];
        mon.pc = freeBoxSlot(data.box);
        data.box.push(mon);
      } else data.party.push(mon);
      registerCaught(data.progress, national);
      return { delta: { give: [mon], ...(toBox ? { toBox: true } : {}) }, reply: null };
    },
  });
  return receipt.entry;
}

const monCount = (data, uid) => [data.party, data.box].reduce((n, list) => n + (list?.filter((mon) => mon?.uid === uid).length ?? 0), 0);
export function checkWildCaptureSnapshot(data, previous, authority) {
  const pending = authority?.wildCaptureSync;
  if (!pending) return true;
  if (!object(data?.bag) || !object(previous?.bag) || !Array.isArray(data.party) ||
      (data.box !== undefined && !Array.isArray(data.box))) return false;
  for (const id of pending.balls) {
    const carried = Object.hasOwn(data.bag, id) ? data.bag[id] : 0;
    const saved = Object.hasOwn(previous.bag, id) ? previous.bag[id] : 0;
    if (!integer(carried, 0, Number.MAX_SAFE_INTEGER) || !integer(saved, 0, Number.MAX_SAFE_INTEGER) || carried > saved) return false;
  }
  for (const uid of pending.uids) {
    // A later authoritative trade can transfer the captured creature before the first cloud save.
    if ((authority.trade?.gone ?? []).includes(uid)) continue;
    if (monCount(data, uid) !== 1) return false;
  }
  return true;
}

export function settleWildBall(session, command, rid, lease, random = randomInt, specialBalls = false, prepareRespawn) {
  const shot = validateBall(command, specialBalls);
  const store = session.ctx.store;
  const save = store.readSave(session.account, session.charId, "MAIN");
  const key = rid !== undefined ? "wildball:req:" + rid : "wildball:lease:" + (lease?.id ?? "none") + ":" + command[0];
  const fingerprint = JSON.stringify([session.region, session.channel, command.slice(2)]);
  const old = save?.authority?.receipts?.find((receipt) => receipt.key === key);
  if (old) {
    if (old.fingerprint !== fingerprint) fail("Conflicting capture replay");
    return { receipt: old, replay: true };
  }
  const record = lease?.record;
  if (!record || !session.shown || session.place !== session.region || lease.until <= Date.now() ||
      record.id !== shot.target || !Number.isFinite(lease.hp) || lease.hp <= 0) fail("Claim this wild Pokémon first");
  const info = species.get(record.national);
  if (!info || info.legend || !Number.isFinite(info.catch)) fail("Target is outside capture preview");
  const [x, z] = session.a ?? [];
  const playerDistance = Math.hypot(x - record.x, z - record.z);
  if (!Number.isFinite(playerDistance) || playerDistance > 18 ||
      Math.hypot(x + shot.dx * shot.reach - record.x, z + shot.dz * shot.reach - record.z) > 2) fail("Ball missed the target area");
  if (!save) fail("Save your character first");
  if (Date.now() < (session.wildNextCapture ?? 0)) fail("Wait before throwing another ball");
  const bag = save.data?.bag;
  const have = object(bag) && Object.hasOwn(bag, shot.ball.id) ? bag[shot.ball.id] : 0;
  if (!Number.isSafeInteger(have) || have <= 0) fail("No such ball in the saved bag");
  const status = previewStatuses.has(lease.status) ? lease.status : undefined;
  const multiplier = wildBallMultiplier(shot.ball, record, info, save, lease, Date.now());
  const caught = random(1000000) < previewOdds(info, lease.hp, lease.maxHp, shot.ball, status, multiplier) * 1000000;
  let respawnUntil;
  const receipt = transact(store, session, {
    key, fingerprint, rev: save.rev, why: caught ? "a catch" : "a throw",
    decide(data, authority) {
      if (!object(data?.bag) || !object(data.progress) || !Array.isArray(data.party) ||
          (data.box !== undefined && !Array.isArray(data.box))) fail("Save format is not ready for capture");
      const sync = authority.wildCaptureSync ??= { balls: [], uids: [] };
      if (caught && sync.uids.length >= 128) fail("Synchronize recent captures before catching another creature");
      if (!sync.balls.includes(shot.ball.id)) sync.balls.push(shot.ball.id);
      if (have === 1) delete data.bag[shot.ball.id]; else data.bag[shot.ball.id] = have - 1;
      const delta = { items: { [shot.ball.id]: -1 } };
      let uid;
      if (caught) {
        const mon = caughtMon(record, info, session, shot.ball);
        uid = mon.uid;
        sync.uids.push(uid);
        const toBox = !fitsParty(data.party.length);
        if (toBox) {
          data.box ??= [];
          mon.pc = freeBoxSlot(data.box);
          data.box.push(mon);
          delta.toBox = true;
        } else data.party.push(mon);
        registerCaught(data.progress, mon.national);
        delta.give = [mon];
        respawnUntil = prepareRespawn?.({ key, fingerprint });
      }
      return { delta, reply: { target: record.id, ball: shot.ball.id, caught, ...(uid ? { uid } : {}), ...(status ? { status } : {}),
        ...(specialBallIds.has(shot.ball.id) ? { multiplier } : {}) } };
    },
  });
  return { receipt, replay: false, respawnUntil };
}
