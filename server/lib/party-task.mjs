import { randomUUID } from "node:crypto";
import { cooperativeErrands, cooperativeTarget, hydrateErrandReach, markErrandReached } from "./errands.mjs";
import { ActionError } from "./settlement.mjs";

const validTime = (value) => Number.isSafeInteger(value) && value > 0;
const fail = (why, text) => { throw new ActionError(why, text); };
const mine = (store, account, char, quest) => store.readSave(account, char.id, "MAIN")?.authority?.errands?.[quest];

// Read older party files without a plan, and discard enrollment for removed
// characters rather than resurrecting it if they later join again.
export function readPartyTask(task, members) {
  if (!task || typeof task.id !== "string" || !/^[a-f0-9-]{36}$/.test(task.id) || !cooperativeErrands.has(task.quest) ||
      !validTime(task.at) || !Array.isArray(task.joined) || task.joined.length > 4) return null;
  const seen = new Set();
  const joined = [];
  for (const entry of task.joined) {
    if (!members.includes(entry?.key) || seen.has(entry.key) || !validTime(entry.generation) || !validTime(entry.at) || entry.at < task.at) continue;
    seen.add(entry.key);
    joined.push({ key: entry.key, generation: entry.generation, at: entry.at });
  }
  return { id: task.id, quest: task.quest, at: task.at, joined };
}

function progress(service, key, quest) {
  const who = service.lookup(key);
  return who ? mine(service.store, who.account, who.character, quest) : null;
}

function findWitness(service, group, key, mine, place, region, channel) {
  const task = group?.task;
  const signup = task?.joined.find((row) => row.key === key);
  const target = mine?.state === "active" && cooperativeTarget(task?.quest, mine.step);
  if (!signup || !target || mine.reached || signup.generation !== mine.generation || target.place !== place) return null;
  for (const entry of task.joined) {
    if (entry.key === key || !group.members.includes(entry.key)) continue;
    const other = progress(service, entry.key, task.quest);
    const witness = other?.direct?.[mine.step];
    if ((other?.state === "active" || other?.state === "done") && other.generation === entry.generation && witness &&
        witness.at > signup.at && witness.at > entry.at && witness.place === place && witness.region === region && witness.channel === channel) {
      return witness;
    }
  }
  return null;
}

export function partyTaskView(service, account, char) {
  const key = account.id + ":" + char.id;
  const group = service.byMember.get(key);
  if (!group) return { inParty: false, leader: false, choices: [], plan: null };
  const task = group.task;
  const self = task && mine(service.store, account, char, task.quest);
  const registration = task?.joined.find((row) => row.key === key && row.generation === self?.generation && self?.state !== "dropped");
  const session = service.live.get(key);
  const authority = service.store.readSave(account, char.id, "MAIN")?.authority?.errands ?? {};
  const leader = group.leader === key;
  return {
    inParty: true, leader,
    choices: leader ? Object.keys(authority).filter((id) => authority[id]?.state === "active" && cooperativeErrands.has(id))
      .map((id) => cooperativeErrands.get(id)) : [],
    plan: task ? {
      ...cooperativeErrands.get(task.quest), id: task.id, quest: task.quest, joined: !!registration, canEnroll: self?.state === "active" && !registration,
      canClaim: !!(service.current(session) && session.shown && findWitness(service, group, key, self, session.place, session.region, session.channel)),
      members: group.members.map((member) => {
        const current = progress(service, member, task.quest);
        const accepted = task.joined.some((row) => row.key === member && row.generation === current?.generation && current?.state !== "dropped");
        return { name: service.identity(member)?.name ?? "队友", you: member === key, joined: accepted,
          ...(accepted ? { step: current.step, done: current.state === "done", reached: current.reached === true } : {}) };
      }),
    } : null,
  };
}

export function updatePartyTask(service, account, char, request) {
  const key = account.id + ":" + char.id, group = service.byMember.get(key);
  if (!group) fail("party", "请先建立或加入队伍。");
  const session = service.live.get(key);
  if (!service.current(session)) fail("offline", "请先让该角色进入多人频道。");
  const now = Date.now();
  let task = group.task;
  const op = request?.op;
  if (op === "select" || op === "clear") {
    if (group.leader !== key) fail("leader", "只有队长可以设置共享支线。");
    if (op === "clear") {
      if (!task || request.id !== task.id) fail("plan", "队伍目标已变化，请刷新后再试。");
      task = null;
    }
    else {
      if (!cooperativeErrands.has(request.quest) || mine(service.store, account, char, request.quest)?.state !== "active") {
        fail("quest", "请选择自己已接取的可共享支线。");
      }
      if (task?.quest === request.quest) return partyTaskView(service, account, char);
      task = { id: randomUUID(), quest: request.quest, at: now, joined: [] };
    }
  } else {
    if (!task || request?.id !== task.id) fail("plan", "队伍目标已变化，请刷新后再试。");
    const saved = service.store.readSave(account, char.id, "MAIN");
    const row = saved?.authority?.errands?.[task.quest];
    const enrollment = task.joined.find((a) => a.key === key);
    if (op === "enroll") {
      if (row?.state !== "active") fail("quest", "请先在自己的任务日志接取同一支线。");
      if (row.generation === enrollment?.generation) return partyTaskView(service, account, char);
      task = { ...task, joined: [...task.joined.filter((other) => other.key !== key), { key, generation: row.generation, at: now }] };
    } else if (op === "withdraw") {
      task = { ...task, joined: task.joined.filter((other) => other.key !== key) };
    } else if (op === "claim") {
      if (row?.state === "active" && row.reached && row.generation === enrollment?.generation) return partyTaskView(service, account, char);
      if (!session.shown || !findWitness(service, group, key, row, session.place, session.region, session.channel)) {
        fail("witness", "当前步骤没有符合队伍、报名时间、地图和频道的队友到达记录。");
      }
      markErrandReached(session, task.quest, saved, row);
      hydrateErrandReach(session);
      return partyTaskView(service, account, char);
    } else fail("op", "未知的共享任务操作。");
  }
  const next = new Map(service.groups);
  const { task: oldTask, ...rest } = group;
  next.set(group.id, { ...rest, ...(task ? { task } : {}) });
  service.save(next);
  service.publish(group.members);
  return partyTaskView(service, account, char);
}
