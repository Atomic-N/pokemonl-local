import fs from "node:fs";
import { o as content } from "../../site/assets/data-IuizoiZd.js";
import { Oy as parseRoom, Gf as questMoney, zf as defaultEconomy, Xa as reachedFlag, Za as normalizeRegion } from "../../site/assets/names-zzNKPH-T.js";
import { ActionError, transact } from "./settlement.mjs";
import { landmarkAt } from "./landmarks.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const regions = new Map(wiki.quests.map((q) => [q.id, q.region]));
const itemIds = new Set(wiki.items.map((i) => i.id));
const typeNames = wiki.types.names;
const dex = new Map(wiki.species.map((mon) => [mon.n, mon]));
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const flag = (value) => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value);
const only = (data, keys) => Object.keys(data).every((key) => keys.includes(key));
const bundle = (items) => items === undefined || (object(items) && Object.entries(items).every(([id, n]) => itemIds.has(id) && integer(n)));
const rewardOk = (reward) => reward === undefined || (object(reward) &&
  only(reward, ["items", "money", "flags", "badges"]) && bundle(reward.items) &&
  (reward.money === undefined || integer(reward.money)) &&
  [reward.flags, reward.badges].every((list) => list === undefined || (Array.isArray(list) && list.every(flag))));
const requiresOk = (requires) => requires === undefined || flag(requires) || (object(requires) &&
  only(requires, ["all", "none", "any"]) && Object.values(requires).every((list) => Array.isArray(list) && list.every(flag)));
function objectiveTarget(task) {
  if (task?.type === "reach") return { place: "world:" + normalizeRegion(task.region), x: task.at[0], z: task.at[1], radius: task.r ?? 4 };
  if (task?.type === "discover") return landmarkAt(normalizeRegion(task.region), task.id);
}
const positional = (task) => task?.type === "reach" || task?.type === "discover";

function supported(q) {
  return q.kind === "side" && typeof regions.get(q.id) === "string" && regions.get(q.id) &&
    only(q, ["id", "kind", "requires", "steps", "reward"]) && requiresOk(q.requires) && rewardOk(q.reward) &&
    q.steps.length > 0 && q.steps.every((step, i) => {
      const d = step.do;
      if (!d || !only(step, ["id", "do", "give", "reward"]) || !bundle(step.give) || !rewardOk(step.reward) ||
        (i > 0 && step.give) || (i < q.steps.length - 1 && step.reward)) return false;
      if (d.type === "reach") return only(d, ["type", "region", "at", "r", "to"]) &&
        typeof d.region === "string" && /^[a-z0-9-]+$/.test(normalizeRegion(d.region)) &&
        Array.isArray(d.at) && d.at.length === 2 && d.at.every(Number.isFinite) &&
        (d.r === undefined || (Number.isFinite(d.r) && d.r > 0 && d.r <= 100)) &&
        (d.to === undefined || typeof d.to === "string");
      if (d.type === "discover") return only(d, ["type", "region", "id", "to"]) &&
        typeof d.region === "string" && typeof d.id === "string" && !!objectiveTarget(d) &&
        (d.to === undefined || typeof d.to === "string");
      // Showing a Pokémon is proven by the party plus the same conversation lock.
      if (d.type === "show") {
        if (!only(d, ["type", "to", "species", "types"]) || typeof d.to !== "string" || d.to.length < 1 || d.to.length > 40) return false;
        const bySpecies = d.species === undefined ? null : Array.isArray(d.species) && d.species.length > 0 && d.species.every((n) => dex.has(n));
        const byTypes = d.types === undefined ? null : Array.isArray(d.types) && d.types.length > 0 && d.types.every((t) => typeNames.includes(t));
        return !!((bySpecies || byTypes) && !(bySpecies && byTypes));
      }
      // A talk step only needs the conversation lock the desk handler proves.
      if (d.type === "talk") return only(d, ["type", "to"]) && typeof d.to === "string" && d.to.length >= 1 && d.to.length <= 40;
      if (!itemIds.has(d.item)) return false;
      return d.type === "collect" ? only(d, ["type", "item", "count", "to"]) && integer(d.count) && d.count > 0 &&
        (d.to === undefined || typeof d.to === "string") : d.type === "deliver" &&
        only(d, ["type", "item", "to", "keep"]) && typeof d.to === "string" && (d.keep === undefined || typeof d.keep === "boolean");
    });
}

const catalog = new Map(content.errands.map((q) => [q.id, q]));
const errands = new Map([...catalog].filter(([, q]) => supported(q)));
// The strict server only reconciles the errands it can prove; a trusted client
// reports the step itself, so every authored errand can be settled and paid.
const defOf = (id) => errands.get(id) ?? catalog.get(id);
export const managedErrandIds = Object.freeze([...errands.keys()]);
const titles = new Map(wiki.quests.map((q) => [q.id, q.title]));
export const cooperativeErrands = new Map([...errands].filter(([, def]) => def.steps.some((step) => positional(step.do)))
  .map(([id, def]) => [id, { id, title: titles.get(id) ?? id, total: def.steps.length }]));
export const cooperativeTarget = (id, step) => objectiveTarget(errands.get(id)?.steps[step]?.do);

const area = (place) => parseRoom(place)?.world ?? (/^world:([a-z0-9-]+)$/.exec(place)?.[1]);
const matchesArea = (session, id) => {
  const land = area(session.place);
  return land === id || land === "cave-" + id;
};
const roomKey = (npc) => ("desk:" + npc).slice(0, 48);
// Native client sends this before a conversation. Keep it for the asynchronous
// save/step round-trip, but bind it to the current room and authenticated session.
export function noteErrandTalk(session, msg) {
  if (msg.op !== "lock" || msg.talk !== 1 || typeof msg.k !== "string" || !/^desk:[a-zA-Z0-9_.:@-]{1,43}$/.test(msg.k)) return;
  session.errandTalk = { key: msg.k, place: session.place, until: Date.now() + 300000 };
}

function needs(data, requires) {
  if (requires === undefined) return true;
  const flags = new Set(data.progress.flags);
  const has = (f) => flags.has(f);
  return typeof requires === "string" ? has(requires) :
    (!requires.all || requires.all.every(has)) && (!requires.none || !requires.none.some(has)) &&
    (!requires.any || requires.any.some(has));
}
const stageFlag = (id, step, index) => "quest." + id + "." + (step.id ?? "s" + index);
const stateKey = (id, generation, event) => "errand:" + id + ":" + generation + ":" + event;
const statusError = (why, text) => new ActionError(why, text);

function project(data, def, row, reset = false) {
  const prefix = "quest." + def.id + ".";
  const flags = new Set(data.progress.flags.filter((f) => typeof f !== "string" || !f.startsWith(prefix)));
  if (row.state === "dropped") {
    delete data.progress.quests[def.id];
    if (data.progress.tracked === def.id) data.progress.tracked = "";
  } else {
    const current = Object.hasOwn(data.progress.quests, def.id) ? data.progress.quests[def.id] : null;
    data.progress.quests[def.id] = {
      ...(!reset && object(current) ? current : {}), step: row.step, at: row.at, since: row.since,
      ...(row.state === "done" ? { done: true } : {}),
    };
    if (row.state === "done") {
      flags.add(prefix + "done");
      if (data.progress.tracked === def.id) data.progress.tracked = "";
    } else {
      delete data.progress.quests[def.id].done;
      flags.add(prefix + "active");
      const step = def.steps[row.step];
      flags.add(stageFlag(def.id, step, row.step));
      if (positional(step.do) && row.reached) flags.add(reachedFlag(def.id, row.step));
      if (reset) data.progress.tracked = def.id;
    }
  }
  data.progress.flags = [...flags];
}

// HTTP snapshots still carry ordinary play state, but server-managed quest
// progress is always projected from the authoritative record.
export function projectErrandSave(data, authority) {
  const rows = Object.entries(authority?.errands ?? {});
  if (!rows.length) return true;
  if (!object(data?.progress) || (data.progress.flags !== undefined && !Array.isArray(data.progress.flags)) ||
      (data.progress.quests !== undefined && !object(data.progress.quests))) return false;
  data.progress.flags ??= [];
  data.progress.quests ??= {};
  for (const [id, row] of rows) {
    const definition = defOf(id);
    if (definition) project(data, definition, row);
  }
  return true;
}

function deltas(data) {
  const items = new Map(), flags = new Set();
  let money = 0;
  const have = (id) => Object.hasOwn(data.bag, id) ? data.bag[id] : 0;
  const item = (id, n) => { if (n) items.set(id, (items.get(id) ?? 0) + n); };
  const applyReward = (reward) => {
    if (!reward) return;
    for (const [id, n] of Object.entries(reward.items ?? {})) { item(id, n); if (id === "pokedex" && n) flags.add("item.pokedex"); }
    for (const f of reward.flags ?? []) flags.add(f);
    for (const badge of reward.badges ?? []) flags.add("badge." + badge);
    money += questMoney(reward.money ?? 0, defaultEconomy);
  };
  return {
    item, have, applyReward,
    apply() {
      const total = data.progress.money + money;
      if (!integer(total)) throw statusError("money", "任务金额无效。");
      for (const [id, n] of items) {
        const next = have(id) + n;
        if (!integer(have(id)) || !integer(next)) throw statusError("needs", "背包材料不足或数量无效。");
        if (next > 0) data.bag[id] = next; else delete data.bag[id];
        if (n === 0) items.delete(id);
      }
      data.progress.money = total;
      data.progress.flags = [...new Set([...data.progress.flags, ...flags])];
      return { ...(items.size ? { items: Object.fromEntries(items) } : {}), ...(money ? { money } : {}), ...(flags.size ? { flags: [...flags] } : {}) };
    },
  };
}

// Hydrate at join or after a quest transition, so ordinary movement packets
// do not need to touch the disk when there are no matching reach objectives.
export function hydrateErrandReach(session) {
  const saved = session.ctx.store.readSave(session.account, session.charId, "MAIN");
  session.errandReach = [];
  for (const [id, row] of Object.entries(saved?.authority?.errands ?? {})) {
    const task = defOf(id)?.steps[row.step]?.do;
    if (row.state !== "active" || row.reached || !positional(task)) continue;
    const target = objectiveTarget(task);
    if (target) session.errandReach.push({ id, target, generation: row.generation, step: row.step });
  }
}

export function noteErrandPosition(session) {
  if (!session.shown || !session.errandReach?.length) return;
  const candidates = session.errandReach.filter(({ target }) =>
    session.place === target.place && Math.hypot(session.a[0] - target.x, session.a[1] - target.z) <= target.radius);
  if (!candidates.length) return;
  const store = session.ctx.store;
  try {
    for (const candidate of candidates) {
      const { id, generation, step } = candidate;
      const saved = store.readSave(session.account, session.charId, "MAIN");
      const current = saved?.authority?.errands?.[id];
      if (!current || current.state !== "active" || current.reached ||
          current.generation !== generation || current.step !== step) continue;
      markErrandReached(session, id, saved, current, {
        at: Date.now(), region: session.region, channel: session.channel, place: session.place,
      });
    }
  } catch (error) {
    session.ctx.log("errand waypoint: " + error.message);
  }
  hydrateErrandReach(session);
}

// Direct evidence and the receipt are saved together. A borrowed waypoint
// deliberately has no direct witness; it cannot be passed on to other accounts.
export function markErrandReached(session, id, saved, current, direct = null) {
  const mark = reachedFlag(id, current.step);
  const key = stateKey(id, current.generation, "reach:" + current.step);
  const result = transact(session.ctx.store, session, {
    key, fingerprint: key, rev: saved.rev, why: "a quest waypoint",
    decide(data, authority) {
      const row = { ...current, reached: true };
      if (direct) row.direct = { ...current.direct, [current.step]: direct };
      project(data, errands.get(id), row);
      authority.errands[id] = row;
      return { delta: { flags: [mark] }, reply: null };
    },
  });
  session.send({ t: "settled", ...result.entry, quiet: true });
  return result;
}

// A self-hosted private server can trust the client's own quest reports.
const TRUST = process.env.TRUST_CLIENT !== "0";

export function errand(session, msg) {
  const reply = (payload) => session.send({ t: "errand", ...payload });
  const no = (why, text) => session.send({ t: "refused", of: "errand", why, text });
  if (TRUST && msg && typeof msg.quest === "string" && !catalog.has(msg.quest)) {
    // Only ids the build has never heard of stay the client's own business.
    const meta = { of: msg.op, quest: msg.quest, ...(msg.op === "step" && msg.step !== undefined ? { step: msg.step } : {}) };
    return reply({ ...meta, ok: true });
  }
  try {
    const q = errands.get(msg.quest) ?? (TRUST ? catalog.get(msg.quest) : null);
    if (!catalog.has(msg.quest)) throw statusError("quest", "找不到这项任务。");
    if (!q) throw statusError("local", "这项任务的规则暂未接入多人服。");
    if (!["start", "step", "drop"].includes(msg.op)) throw statusError("quest", "未知的任务操作。");
    const store = session.ctx.store;
    const saved = store.readSave(session.account, session.charId, "MAIN");
    if (!saved) throw statusError("moved", "请先保存角色再处理任务。");
    const current = saved.authority?.errands?.[q.id];
    const local = saved.data?.progress?.quests?.[q.id];
    const meta = { of: msg.op, quest: q.id, ...(msg.op === "step" ? { step: msg.step } : {}) };
    const replay = (key) => {
      const receipt = saved.authority?.receipts?.find((row) => row.key === key);
      if (receipt) session.send({ t: "settled", ...receipt.entry, quiet: true });
      return reply({ ...(receipt?.reply ?? meta), since: current.since });
    };
    if (msg.op === "start" && current?.state === "active") return replay(stateKey(q.id, current.generation, "start"));
    if (msg.op === "drop" && current?.state === "dropped") return replay(stateKey(q.id, current.generation, "drop"));
    if (msg.op === "step" && !integer(msg.step)) throw statusError("needs", "任务步骤无效。");
    if (msg.op === "step" && current && current.state !== "dropped" && msg.step < current.step) {
      return replay(stateKey(q.id, current.generation, "step:" + msg.step));
    }
    if (current?.state === "done" || local?.done) throw statusError("done", "这项任务已经完成。");
    const activeTask = current?.state === "active" ? q.steps[current.step]?.do : null;
    // Automatic location steps may complete in another map (e.g. a cave).
    // Their persisted, step-bound coordinate proof still has to exist.
    const autoWaypoint = msg.op === "step" && positional(activeTask) && !activeTask.to;
    // A trusted client reports the step it just finished in its own save: the
    // area, the conversation lock and the bag are its evidence, not ours.
    if (!TRUST && msg.op !== "drop" && !autoWaypoint && !matchesArea(session, regions.get(q.id))) {
      throw statusError("site", "请返回任务所在地区。");
    }
    if (!TRUST && msg.op === "step" && (!current || current.state !== "active" || msg.step !== current.step)) {
      throw statusError("needs", "请先接受任务并按任务日志顺序完成。");
    }
    if (msg.op === "drop" && !current) return reply(meta);
    const generation = msg.op === "start" ? (current?.generation ?? 0) + 1 : (current?.generation ?? 1);
    const event = msg.op === "step" ? "step:" + msg.step : msg.op;
    const key = stateKey(q.id, generation, event);
    const result = transact(store, session, {
      key, fingerprint: key, rev: saved.rev, why: "a quest", decide(data, authority) {
        if (!object(data?.bag) || !object(data?.progress) || !integer(data.progress.money) ||
          (data.progress.flags !== undefined && !Array.isArray(data.progress.flags)) ||
          (data.progress.quests !== undefined && !object(data.progress.quests))) {
          throw statusError("moved", "当前存档的任务数据未准备好。");
        }
        data.progress.flags ??= [];
        data.progress.quests ??= {};
        const change = deltas(data);
        const since = Date.now();
        const row = { ...current, generation, since, step: current?.step ?? 0, at: current?.at ?? (integer(local?.at) ? local.at : 0), state: "active" };
        if (msg.op === "start") {
          if (!needs(data, q.requires)) throw statusError("needs", "尚未满足接受任务的条件。");
          row.step = 0;
          delete row.reached;
          delete row.direct;
          change.applyReward({ items: q.steps[0].give });
        } else if (msg.op === "drop") {
          for (const [id, n] of Object.entries(q.steps[0].give ?? {})) {
            const have = change.have(id);
            if (!TRUST && (!integer(have) || have < n)) throw statusError("needs", "请先归还任务借出的物品，再放弃任务。");
            const back = TRUST && integer(have) ? Math.min(have, n) : n;
            if (back) change.item(id, -back);
          }
          row.state = "dropped";
        } else {
          // A trusted client already advanced its own copy of the errand: adopt
          // the step it names instead of insisting on a "start" we never saw.
          if (TRUST && (!current || current.state !== "active")) row.step = Math.max(0, msg.step);
          const step = q.steps[row.step];
          if (!step) {
            row.state = "done";
            change.applyReward(q.reward);
          } else {
            const d = step.do;
            if (!TRUST) {
              if (d.to && (!session.errandTalk || session.errandTalk.key !== roomKey(d.to) ||
                session.errandTalk.place !== session.place || session.errandTalk.until < since)) {
                throw statusError("needs", "请和这一步指定的 NPC 交谈。");
              }
              if (positional(d)) {
                if (!row.reached) throw statusError("needs", "这一步还没有到达指定地点。");
              } else if (d.type === "talk") {
                // The conversation lock above is the whole proof for this step.
              } else if (d.type === "show") {
                const party = (Array.isArray(data.party) ? data.party : []).filter(
                  (mon) => mon && mon.egg === undefined && Number.isSafeInteger(mon.national));
                const wanted = (d.types ?? []).map((name) => typeNames.indexOf(name));
                const shown = party.some((mon) => d.species
                  ? d.species.includes(mon.national)
                  : (dex.get(mon.national)?.types ?? []).some((type) => wanted.includes(type)));
                if (!shown) throw statusError("needs", "队伍里没有这一步要展示的宝可梦。");
              } else {
                const required = d.type === "collect" ? d.count : 1;
                const count = change.have(d.item);
                if (!integer(count) || count < required) throw statusError("needs", "这一步的材料还没收齐。");
                if (d.type === "deliver" && !d.keep) change.item(d.item, -required);
              }
            } else if (d.type === "deliver" && !d.keep && d.item) {
              // Only a real hand-over takes items out of the bag. Every other
              // step type (catch/see/battle/pickup/open/hint/talk/show/reach/
              // discover) is the client's own evidence and passes through.
              const have = change.have(d.item);
              const required = integer(d.count) && d.count > 0 ? d.count : 1;
              if (integer(have) && have >= required) change.item(d.item, -required);
            }
            delete row.reached;
            change.applyReward(step.reward);
            row.step++;
            if (row.step === q.steps.length) { row.state = "done"; change.applyReward(q.reward); }
          }
        }
        const delta = change.apply();
        project(data, q, row, msg.op === "start");
        authority.errands ??= {};
        authority.errands[q.id] = row;
        return { delta, reply: { ...meta, since } };
      },
    });
    session.send({ t: "settled", ...result.entry, quiet: true });
    reply(result.reply);
    hydrateErrandReach(session);
    noteErrandPosition(session);
  } catch (error) {
    if (!(error instanceof ActionError)) session.ctx.log("errand: " + error.message);
    no(error instanceof ActionError ? error.why : "local", error instanceof ActionError ? error.message : "任务结算失败，请重新打开任务日志。");
  }
}
