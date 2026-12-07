import fs from "node:fs";
import * as native from "../../site/assets/names-zzNKPH-T.js";
import { yt as board } from "../../site/assets/data-IuizoiZd.js";
import { ActionError, transact } from "./settlement.mjs";

// Supported native deliveries and routes to these known faction desks.
// Verify desk and region; room/cave coordinates are not collision-authoritative.
const desks = new Map([
  ["desk@rocket-hideout", (place) => place === "world:cave-rocket-hideout" || native.Oy(place)?.world === "mahogany"],
  ["desk@galactic-jubilife", (place) => native.Oy(place)?.world === "jubilife"],
]);
const object = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const safe = (x) => Number.isSafeInteger(x) && x >= 0;
const fail = (why, text) => { throw new ActionError(why, text); };
const errandFlags = (prefix, flags) => flags.filter((f) => typeof f !== "string" || !f.startsWith(prefix));

const routeTypes = new Set(["patrol", "circuit", "stakeout", "casing"]);
export function factionJob(id) {
  if (typeof id !== "string" || !/^board-(rocket|galactic)-\d{1,7}-[1-4]$/.test(id)) return null;
  const def = native.Qi(id, board), final = def?.steps?.at(-1);
  const credit = final?.reward?.standing?.[def?.faction];
  if (!final?.do || !desks.has(final.do.to) || !safe(credit) || credit <= 0 || !safe(def.board?.minutes) || !def.board.minutes) return null;
  const base = { id, team: def.faction, rank: def.rank, desk: final.do.to, credit, minutes: def.board.minutes };
  if (def.board.type === "supply" && def.steps.length === 1 && final.do.type === "deliver" && !final.do.keep && typeof final.do.item === "string") {
    return { ...base, kind: "supply", item: final.do.item, points: [] };
  }
  if (!routeTypes.has(def.board.type) || final.do.type !== "talk" || def.steps.length < 2 || def.steps.length > 6) return null;
  const points = [];
  for (const stage of def.steps.slice(0, -1)) {
    const d = stage.do;
    if (d?.type !== "reach" || !/^world:[a-z0-9-]+$/.test(d.region) || !Array.isArray(d.at) || d.at.length !== 2 ||
        !d.at.every(Number.isFinite) || !Number.isFinite(d.r) || d.r <= 0 || d.r > 15 || stage.reward || stage.give || stage.cost) return null;
    points.push({ place: d.region, x: d.at[0], z: d.at[1], radius: d.r });
  }
  return { ...base, kind: "patrol", points };
}

/* The thirty faction story missions the wiki carries (kind === "mission") have
   no team field of their own: the client files them under the same faction codes
   its standing map uses, so the id prefix is the team. */
const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const missionTeams = [
  ["team-rocket-", "rocket"], ["team-galactic-", "galactic"], ["team-aqua-", "aqua"], ["team-magma-", "magma"],
  ["ranger-", "rangers"], ["police-", "police"], ["league-", "league"],
];
const missions = new Map(wiki.quests.filter((q) => q.kind === "mission").map((q) => [q.id, q]));
// Same default the offline build credits for a mission without its own number.
const MISSION_CREDIT = 10;
export function factionMission(id) {
  if (typeof id !== "string" || !missions.has(id)) return null;
  const hit = missionTeams.find(([prefix]) => id.startsWith(prefix));
  if (!hit) return null;
  return { id, team: hit[1], kind: "mission", credit: MISSION_CREDIT, points: [] };
}
export const factionDef = (id) => factionJob(id) ?? factionMission(id);

export function currentFactionJobs(at = Date.now()) {
  return [...native["$i"]("rocket", at, board), ...native["$i"]("galactic", at, board)].map((def) => factionJob(def.id)).filter(Boolean);
}
export const factionSupply = (id) => { const job = factionJob(id); return job?.kind === "supply" ? job : null; };
export const currentSupplies = (at = Date.now()) => currentFactionJobs(at).filter((job) => job.kind === "supply");

const stepOf = (job) => job?.step ?? 0;
const taken = (id, job) => ({ op: "taken", mission: id, by: job.by, ...(job.kind === "patrol" ? { has: (1 << stepOf(job)) - 1 } : {}) });

function projection(data, authority) {
  if (!object(data?.progress)) return false;
  const ledger = authority.factionJobs;
  const progress = data.progress;
  if ((progress.flags !== undefined && !Array.isArray(progress.flags)) ||
      (progress.quests !== undefined && !object(progress.quests)) ||
      (progress.factions !== undefined && !object(progress.factions))) return false;
  progress.flags ??= []; progress.quests ??= {}; progress.factions ??= {};
  for (const [team, total] of Object.entries(ledger.standing ?? {})) progress.factions[team] = total;
  for (const [id, job] of Object.entries(ledger.jobs ?? {})) {
    const prefix = "quest." + id + ".";
    progress.flags = errandFlags(prefix, progress.flags);
    const completed = job.state === "done";
    const active = job.state === "active";
    const step = stepOf(job);
    progress.quests[id] = { step: completed ? step + 1 : step, at: job.atDay, since: job.since, by: job.by,
      ...(active ? {} : { done: true }), ...(!active && !completed ? { lost: true } : {}) };
    if (active) {
      progress.flags.push(prefix + "active", prefix + "s" + step);
      for (let i = 0; i < step; i++) progress.flags.push(native.Xa(id, i));
    }
    else if (completed) progress.flags.push(prefix + "done");
    if (!active && progress.tracked === id) progress.tracked = "";
  }
  return true;
}

export function projectFactionJobs(data, authority) {
  return !authority?.factionJobs || projection(data, authority);
}

const emit = (session, fields) => session.send({ t: "faction", ...fields });
function commit(session, saved, id, op, decide, kind = saved.authority?.factionJobs?.jobs[id]?.kind) {
  const result = transact(session.ctx.store, session, {
    key: "job:" + id + ":" + op, fingerprint: id, rev: saved.rev, why: kind === "patrol" ? "a faction patrol job" : "a faction supply job",
    decide(data, authority) {
      const state = (authority.factionJobs ??= { active: null, jobs: {}, standing: {} });
      if (!projection(data, authority)) fail("moved", "当前角色的任务存档尚未准备好。");
      const outcome = decide(data, state);
      projection(data, authority);
      return outcome;
    },
  });
  session.send({ t: "settled", ...result.entry, quiet: true });
  if (result.reply) emit(session, result.reply);
  return result;
}

function expire(session, saved) {
  const jobs = saved?.authority?.factionJobs;
  const active = jobs?.jobs[jobs.active];
  if (!active || active.by > Date.now()) return saved;
  commit(session, saved, jobs.active, "expire", (data, state) => {
    const id = state.active;
    state.jobs[id].state = "expired";
    state.active = null;
    return { delta: {}, reply: { op: "lost", mission: id } };
  });
  return session.ctx.store.readSave(session.account, session.charId, "MAIN");
}

export function restoreFactionJob(session) {
  const saved = session.ctx.store.readSave(session.account, session.charId, "MAIN");
  try {
    const state = expire(session, saved)?.authority?.factionJobs;
    if (state) emit(session, state.active ? taken(state.active, state.jobs[state.active]) : { op: "taken" });
    bindWaypoint(session, state?.active, state?.jobs?.[state.active]);
  } catch (error) { session.ctx.log("faction job restore: " + error.message); }
}

function bindWaypoint(session, id, job) {
  const step = stepOf(job);
  const point = job?.kind === "patrol" && job.state === "active" ? factionJob(id)?.points[step] : null;
  session.factionWaypoint = point ? { id, step, point } : null;
}

export function noteFactionJobPosition(session) {
  const next = session.factionWaypoint;
  if (!next || !session.shown || session.place !== next.point.place || !session.a ||
      Math.hypot(session.a[0] - next.point.x, session.a[1] - next.point.z) > next.point.radius) return;
  try {
    const saved = expire(session, session.ctx.store.readSave(session.account, session.charId, "MAIN"));
    const state = saved?.authority?.factionJobs, active = state?.jobs[next.id];
    if (state?.active !== next.id || active?.state !== "active" || stepOf(active) !== next.step) {
      bindWaypoint(session, state?.active, state?.jobs?.[state.active]);
      return;
    }
    commit(session, saved, next.id, "point:" + next.step, (data, ledger) => {
      const row = ledger.jobs[next.id];
      row.step = next.step + 1;
      return { delta: { flags: [native.Xa(next.id, next.step)] }, reply: taken(next.id, row) };
    });
    bindWaypoint(session, next.id, { ...active, step: next.step + 1 });
  } catch (error) { session.ctx.log("faction waypoint: " + error.message); }
}

const standingOf = (progress) => {
  const factions = object(progress?.factions) ? progress.factions : {};
  const left = object(progress?.left) ? progress.left : {};
  return {
    list: Object.entries(factions),
    codes: [],
    left: Object.entries(left).map(([team, row]) => [team, (row && Number.isFinite(row.points) ? row.points : 0),
      (row && Number.isFinite(row.at) ? row.at : 0)]),
  };
};

// Trusted-mode ops: the client reports what happened, the desk only keeps score.
// The score still has to reach the save: a reload reads it back from there, so
// answering without a transaction lost every point and every departure.
function trustedFaction(session, msg) {
  const op = msg.op;
  const saved = session.ctx.store.readSave(session.account, session.charId, "MAIN");
  if (!saved) return emit(session, { op: "deskno", faction: msg.faction, text: "请先保存角色。" });
  const progress = saved.data?.progress ?? {};
  const def = msg.mission ? factionDef(msg.mission) : null;
  const faction = (typeof msg.faction === "string" && msg.faction) || def?.team || null;
  if (op === "standing") return emit(session, { op: "standing", ...standingOf(progress) });
  const factions = object(progress.factions) ? progress.factions : {};
  if (!faction) {
    // Nothing to score: answer in the shape the desk asked in, never with a
    // credit carrying a null faction (the client would file it under a null key).
    if (op === "intel") emit(session, { op: "intel", species: msg.species, wild: false });
    else if (msg.faction || msg.mission) emit(session, { op: "deskno", faction: msg.faction, text: "这个阵营的柜台还没有接入本服。" });
    return;
  }
  if (op !== "done" && op !== "credit" && op !== "leave" && op !== "rejoin") {
    // "keep" and "intel" are notes from the desk, not scores: answer them
    // without inventing points the client never reported.
    if (op === "intel") emit(session, { op: "intel", species: msg.species, wild: false });
    return;
  }
  const known = Number.isFinite(factions[faction]) ? factions[faction] : 0;
  const points = Number.isSafeInteger(msg.points) ? msg.points : (def?.credit ?? MISSION_CREDIT);
  const key = ["fac", op, faction, msg.mission ?? "", msg.step ?? "", saved.rev].join(":");
  const result = transact(session.ctx.store, session, {
    key, fingerprint: key, rev: msg.rev,
    why: op === "leave" ? "leaving a team" : op === "rejoin" ? "rejoining a team" : "a faction standing",
    decide(data) {
      const p = (data.progress ??= {});
      const teams = (p.factions ??= {});
      const gone = (p.left ??= {});
      if (!object(teams) || !object(gone)) fail("moved", "当前角色的阵营存档尚未准备好。");
      if (op === "leave") {
        const total = Number.isFinite(teams[faction]) ? teams[faction] : known;
        const at = Date.now();
        teams[faction] = 0;
        gone[faction] = { points: total, at };
        return { delta: {}, reply: { op: "left", faction, points: total, at } };
      }
      if (op === "rejoin") {
        const kept = object(gone[faction]) && Number.isFinite(gone[faction].points) ? gone[faction].points : 0;
        delete gone[faction];
        teams[faction] = kept;
        return { delta: {}, reply: { op: "back", faction, total: kept } };
      }
      const base = Number.isFinite(teams[faction]) ? teams[faction] : 0;
      const total = base + points;
      if (!safe(total)) fail("rank", "声望数值超限。");
      teams[faction] = total;
      return {
        delta: {},
        reply: {
          op: "credit", faction, points, total,
          ...(msg.mission ? { mission: msg.mission } : {}), ...(msg.why ? { why: msg.why } : {}),
        },
      };
    },
  });
  session.send({ t: "settled", ...result.entry, quiet: true });
  if (result.reply) emit(session, result.reply);
  // Joining or leaving touches both the standing and the "left" record; a full
  // standing keeps the client's copy of those two maps exact.
  if (op === "leave" || op === "rejoin") {
    emit(session, { op: "standing", ...standingOf(session.ctx.store.readSave(session.account, session.charId, "MAIN")?.data?.progress) });
  }
  return result;
}

export function handleFactionJob(session, msg) {
  const id = msg.mission, op = msg.op;
  if (["standing", "keep", "intel", "leave", "rejoin"].includes(op)) return trustedFaction(session, msg);
  // A private server trusts the client's own completion report.
  if (op === "done" && process.env.TRUST_CLIENT !== "0") return trustedFaction(session, msg);
  if (!["take", "quit", "done"].includes(op)) {
    if (op === "leave" || op === "rejoin") emit(session, { op: "deskno", faction: msg.faction, text: "当前阶段只接入阵营补给和坐标巡逻。" });
    return;
  }
  try {
    const saved = expire(session, session.ctx.store.readSave(session.account, session.charId, "MAIN"));
    if (!saved) fail("moved", "请先保存角色。");
    const def = factionJob(id);
    if (!def) fail("local", "这项阵营工作暂未接入；目前仅支持火箭队和银河队的补给与坐标巡逻。");
    const boardState = saved.authority?.factionJobs;
    const prior = boardState?.jobs[id];
    const standing = boardState?.standing[def.team] ?? saved.data?.progress?.factions?.[def.team];
    const left = saved.data?.progress?.left;
    const eligible = safe(standing) && native.vg(standing) >= def.rank && !(object(left) && Object.hasOwn(left, def.team));
    if (op === "take") {
      if (prior?.state === "active" && boardState.active === id) return emit(session, taken(id, prior));
      if (prior) fail("old", "这份补给工作已经领取或结束。");
      if (boardState?.active) fail("busy", "请先完成或放弃已有的阵营工作。");
      if (!currentFactionJobs().some((job) => job.id === id)) fail("day", "这份补给工作不在今天的任务板上。");
      if (!eligible) fail("rank", "当前阵营声望不足，或该阵营尚未加入。");
      commit(session, saved, id, op, (data, state) => {
        const now = Date.now(), by = now + def.minutes * 60000;
        // At most a few supported posts a day; keep more than the whole active rotation.
        const rows = Object.entries(state.jobs).slice(-63);
        state.jobs = Object.fromEntries(rows);
        state.jobs[id] = { state: "active", since: now, atDay: 0, by, kind: def.kind, step: 0 };
        state.active = id;
        return { delta: {}, reply: taken(id, state.jobs[id]) };
      }, def.kind);
      bindWaypoint(session, id, { kind: def.kind, state: "active", step: 0 });
      return;
    }
    if (op === "done" && prior?.state === "done") {
      const previous = saved.authority.receipts.find((receipt) => receipt.key === "job:" + id + ":done");
      if (previous) {
        session.send({ t: "settled", ...previous.entry, quiet: true });
        // At replay time restore the current total, never an obsolete credit total.
        emit(session, { ...previous.reply, total: boardState.standing[def.team] });
        return;
      }
    }
    if (op === "quit" && prior?.state === "quit") return emit(session, { op: "lost", mission: id });
    if (!prior || prior.state !== "active" || boardState.active !== id) fail("active", "这份补给工作尚未接取或已结束。");
    if (op === "quit") {
      commit(session, saved, id, op, (data, state) => {
        state.jobs[id].state = "quit"; state.active = null;
        return { delta: {}, reply: { op: "lost", mission: id } };
      });
      session.factionWaypoint = null;
      return;
    }
    const talk = session.errandTalk;
    if (stepOf(prior) !== def.points.length) fail("points", "请按顺序完成全部巡逻点再报告。");
    if (msg.step !== def.points.length || !session.shown || !desks.get(def.desk)(session.place) || talk?.key !== "desk:" + def.desk ||
        talk.place !== session.place || talk.until < Date.now()) fail("site", "请与接受这份补给的阵营柜台交谈。");
    if (!eligible) fail("rank", "阵营声望不足，这份补给尚未结算。");
    commit(session, saved, id, op, (data, state) => {
      const have = data.bag?.[def.item];
      const total = standing + def.credit;
      if (def.item && (!safe(have) || !have)) fail("stock", "背包里的补给还没收齐。");
      if (!safe(total)) fail("rank", "声望数值超限。");
      if (def.item) {
        if (have === 1) delete data.bag[def.item]; else data.bag[def.item] = have - 1;
      }
      state.jobs[id].state = "done"; state.active = null; state.standing[def.team] = total;
      return { delta: def.item ? { items: { [def.item]: -1 } } : {}, reply: { op: "credit", faction: def.team, mission: id, points: def.credit, total, why: def.item ? "a supply run" : "a patrol" } };
    });
    session.factionWaypoint = null;
  } catch (error) {
    if (!(error instanceof ActionError)) session.ctx.log("faction job: " + error.message);
    emit(session, { op: "no", mission: typeof id === "string" ? id.slice(0, 96) : "", why: op === "take" ? "untaken" : error instanceof ActionError ? error.why : "local",
      text: error instanceof ActionError ? error.message : "补给工作尚未结算，请重试。" });
  }
}
