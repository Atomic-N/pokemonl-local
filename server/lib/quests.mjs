import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { ActionError, transact } from "./settlement.mjs";
import { loadQuestSteps } from "./quest-steps.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const QUESTS = new Map(wiki.quests.map((row) => [row.id, row]));
const count = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (why, text) => { throw new ActionError(why, text); };
const qpOf = (q) => (count(q?.qp, 0, 100000) ? q.qp : 0);
const stageOf = (quest, state) => (state?.stage ?? quest?.steps?.[0]?.id ?? quest?.steps?.[0] ?? 0);

function boot(session) {
  const saved = session.ctx.store.readSave(session.account, session.charId, "MAIN");
  if (!saved) fail("moved", "请先保存角色。");
  return saved;
}
function questsOf(data) {
  data.progress ??= {};
  data.progress.quests ??= {};
  return data.progress.quests;
}
function listOf(data) {
  const out = [];
  for (const [id, state] of Object.entries(questsOf(data))) {
    const quest = QUESTS.get(id);
    if (!quest) continue;
    out.push([id, stageOf(quest, state), Object.entries(state?.chose ?? {}), state?.parts ?? [], state?.level ?? 1]);
  }
  return out;
}
function qpTotal(data) {
  let qp = 0;
  for (const [id, state] of Object.entries(questsOf(data))) {
    if (state?.done) qp += qpOf(QUESTS.get(id));
  }
  return qp;
}
// The client only versions a few requests; wearing another title, or taking a
// quest again, arrives without one. Key the receipt by the save revision so a
// resend still dedupes but a later repeat is a fresh transaction.
const savedRev = (session) =>
  session.ctx.store.readSave(session.account, session.charId, "MAIN")?.rev ?? 0;
function commit(session, msg, key, decide, why) {
  const stamp = msg.rev ?? savedRev(session);
  return transact(session.ctx.store, session, {
    key: "quest:" + key + ":" + stamp, fingerprint: JSON.stringify([key, msg.quest, msg.stage, msg.pick, msg.clue, msg.title]),
    rev: msg.rev, why, decide,
  });
}

/*
 * Epic and mission quests. Stage ids come from the client's own bundle
 * (site/assets/wallstyles-*.js): the wiki only carries prose. A quest is done
 * when next is null, and finishing sets the "quest.<id>.done" flag.
 */
const STEPS = loadQuestSteps();
const stepsOf = (quest) => (STEPS.get(quest.id) ?? []);

export function questHandle(session, msg) {
  const op = msg?.op;
  const snapshot = () => {
    const current = boot(session);
    return { list: listOf(current.data), qp: qpTotal(current.data) };
  };
  if (op === "wear") {
    const title = typeof msg.title === "string" ? msg.title.slice(0, 40) : "";
    const receipt = commit(session, msg, "wear", (data) => {
      data.progress ??= {};
      data.progress.title = title;
      return { delta: {}, reply: null };
    }, "a worn title");
    session.send({ t: "settled", ...receipt.entry, quiet: true });
    return session.send({ t: "quest", op: "worn", title });
  }
  if (op === "clue") {
    const receipt = commit(session, msg, "clue:" + (msg.stage ?? "") + ":" + (msg.clue ?? ""), (data) => {
      const state = questsOf(data)[msg.quest] ??= { stage: msg.stage, parts: [] };
      state.parts ??= [];
      if (msg.clue !== undefined && !state.parts.includes(msg.clue)) state.parts.push(msg.clue);
      return { delta: {}, reply: null };
    }, "a clue");
    session.send({ t: "settled", ...receipt.entry, quiet: true });
    const { list, qp } = snapshot();
    return session.send({ t: "quest", op: "state", list, qp, unlocks: [] });
  }
  if (op === "take") {
    const quest = QUESTS.get(msg.quest);
    if (!quest) fail("quest", "找不到这条任务。");
    const first = stepsOf(quest)[0];
    const receipt = commit(session, msg, "take", (data) => {
      const state = questsOf(data)[quest.id] ??= { stage: first ?? quest.id, chose: {}, parts: [] };
      // Mirror the fields the client's own book keeps beside the stage, so a
      // snapshot or replay reads back the same shape it sent.
      state.step ??= 0;
      state.at ??= 0;
      const active = "quest." + quest.id + ".active";
      (data.progress.flags ??= []);
      if (!data.progress.flags.includes(active)) data.progress.flags.push(active);
      return { delta: { flags: [active] }, reply: null };
    }, "a quest");
    session.send({ t: "settled", ...receipt.entry, quiet: true });
    const { list, qp } = snapshot();
    return session.send({ t: "quest", op: "state", list, qp, unlocks: [] });
  }
  const quest = QUESTS.get(msg.quest);
  if (!quest) fail("quest", "找不到这条任务。");
  const steps = stepsOf(quest);
  const current = boot(session);
  const state = stateOf(current.data, quest.id);
  const stage = msg.stage ?? state.stage ?? steps[0];
  const idx = steps.length ? Math.max(0, steps.indexOf(stage)) : 0;
  const last = !steps.length || idx >= steps.length - 1;
  const next = last ? null : steps[idx + 1];
  const rewards = { items: object(quest.items) ? quest.items : {}, money: count(quest.money, 0, 100000000) ? quest.money : 0 };
  const flags = last ? ["quest." + quest.id + ".done"] : [];
  const receipt = commit(session, msg, (op ?? "step") + ":" + String(stage) + ":" + (msg.pick ?? ""), (data) => {
    const row = questsOf(data)[quest.id] ??= { stage, chose: {}, parts: [] };
    if (msg.pick !== undefined) (row.chose ??= {})[stage] = msg.pick;
    if (last) {
      row.done = true;
      row.stage = stage;
      (data.progress.flags ??= []);
      for (const flag of flags) if (!data.progress.flags.includes(flag)) data.progress.flags.push(flag);
    } else {
      row.stage = next;
    }
    // The client keeps step/at next to stage in its own quest book; a stage
    // change without them left its "step N of M" out of step with the server.
    if (steps.length) row.step = last ? steps.length : Math.max(0, idx + 1);
    if (!Number.isSafeInteger(row.at)) row.at = 0;
    // The finishing flag is what opens a gym door client-side, so it travels
    // with the settled delta as well as with the quest answer below.
    const delta = { money: 0, items: {}, ...(flags.length ? { flags: [...flags] } : {}) };
    if (last) {
      for (const [id, n] of Object.entries(rewards.items)) {
        if (!count(n, 1, 999)) continue;
        (data.bag ??= {});
        data.bag[id] = (data.bag[id] ?? 0) + n;
        delta.items[id] = n;
      }
      data.progress.money = (data.progress.money ?? 0) + rewards.money;
      delta.money = rewards.money;
    }
    return { delta, reply: null };
  }, "a quest stage");
  const settled = receipt.entry.delta ?? {};
  if (Object.keys(settled.items ?? {}).length || settled.money || (settled.flags?.length ?? 0)) {
    session.send({ t: "settled", ...receipt.entry, quiet: true });
  }
  return session.send({ t: "quest", op: "credit", quest: quest.id, stage, next,
    ...(msg.pick !== undefined ? { pick: msg.pick } : {}), qp: qpOf(quest), flags, unlocks: [] });
}

function stateOf(data, id) {
  const row = questsOf(data)[id] ?? {};
  return { stage: row.stage, done: row.done === true };
}
export const questCatalog = QUESTS;
