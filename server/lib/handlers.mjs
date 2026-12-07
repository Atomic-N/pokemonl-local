import { mart } from "./mart.mjs";
import { handleFactionJob, restoreFactionJob, noteFactionJobPosition } from "./faction-jobs.mjs";
import { errand, hydrateErrandReach, noteErrandPosition, noteErrandTalk } from "./errands.mjs";
import { ActionError } from "./settlement.mjs";
import { buyCreature } from "./collector.mjs";
import { questHandle } from "./quests.mjs";
import { subsystem } from "./subsystems.mjs";
import { handleWorldItem as worldItem } from "./world-items.mjs";
import { snagCreature } from "./wild-capture.mjs";

export function createHandlers(ctx) {
  const h = {};

  /* ---- 进图：客户端 join 之后等服务端的 welcome ---- */
  h.join = (ch, msg) => {
    ch.manager.join(ch, msg);
    if (ch.joined) {
      ctx.gathering.snapshot(ch);
      hydrateErrandReach(ch);
      restoreFactionJob(ch);
      ctx.wildLab.snapshot(ch);
    }
  };
  h.arrived = (ch) => {
    ch.manager.arrived(ch);
    ctx.gathering.snapshot(ch);
    noteErrandPosition(ch);
    noteFactionJobPosition(ch);
    ctx.wildLab.snapshot(ch);
    ch.manager.loot.tell(ch);
  };
  h.place = (ch, msg) => {
    const previous = ch.place;
    ch.manager.place(ch, msg);
    ch.manager.trades.moved(ch);
    if (ch.place !== previous) {
      delete ch.errandTalk;
      ctx.wildLab.snapshot(ch);
    }
    ctx.gathering.snapshot(ch);
  };
  h.s = (ch, msg) => {
    const previous = ch.lastStateAt;
    ch.manager.state(ch, msg);
    ch.manager.trades.moved(ch);
    if (ch.lastStateAt !== previous) {
      noteErrandPosition(ch);
      noteFactionJobPosition(ch);
      ctx.wildLab.notePosition(ch);
    }
  };
  h.info = (ch, msg) => ch.manager.info(ch, msg);

  /* ---- 自用私服：这些子系统完全信任客户端上报 ---- */
  // The client keeps the truth in its own save; the server only has to answer
  // so the interface is not left waiting.
  const viaSubsystems = (type) => (ch, msg) => subsystem(type, ch, msg);
  const trusted = {
    care: viaSubsystems("care"),
    wardrobe: viaSubsystems("wardrobe"),
    farm: viaSubsystems("farm"),
    harvest: viaSubsystems("harvest"),
    cook: viaSubsystems("cook"),
    snack: viaSubsystems("snack"),
    home: viaSubsystems("home"),
    work: viaSubsystems("work"),
    sbase: viaSubsystems("sbase"),
    ...Object.fromEntries(["raid", "boss", "turf", "wev", "tw", "nf", "corner", "table", "ct", "fc", "race", "tour", "tourney", "duty"]
      .map((type) => [type, (ch, msg) => ch.send({ t: type, op: msg.op, ok: true, ...(msg.id ? { id: msg.id } : {}) })])),
  };
  for (const [type, run] of Object.entries(trusted)) {
    if (!h[type]) h[type] = (ch, msg) => { if (ch.joined) run(ch, msg); };
  }

  /* ---- 道馆前台与掠夺球：本地没有真人代班，也没有玩家对手 ---- */
  // The gym aide opens the NPC leader challenge, and the shift board is empty:
  // the same answers the offline layer gave before ?online=1 took over.
  h.gym = (ch, msg) => {
    if (!ch.joined) return;
    // No live shift exists on this server. A bare "list" answer has no gym id,
    // which the line panel cannot read, so the real ops (join/leave/start/done)
    // get the "desk shut" answer that the aide says aloud and then releases the
    // line, sending the player to the NPC leader.
    if (msg?.op === "list") return ch.send({ t: "gym", op: "list", on: [] });
    return ch.send({ t: "gym", op: "out", gym: msg?.gym ?? "", why: "shut", text: "本服没有真人代班，请直接挑战馆主。" });
  };
  h.shift = (ch) => { if (ch.joined) ch.send({ t: "shift", op: "yours", post: null }); };
  // A Snag Ball takes the creature itself, so the desk mints the individual and
  // hands it over in delta.give (party, or the PC when the party is full).
  h.snag = (ch, msg) => {
    if (!ch.joined) return;
    const op = msg?.op;
    const national = Number.isSafeInteger(msg?.national) ? msg.national
      : Number.isSafeInteger(msg?.species) ? msg.species : 0;
    if (op !== "npc" && op !== "throw") {
      return ch.send({ t: "snag", op: op ?? "result", ok: true, ...(msg?.uid ? { uid: msg.uid } : {}) });
    }
    try {
      const entry = snagCreature(ch, msg);
      ch.send({ t: "settled", ...entry });
      return ch.send({ t: "snag", op: "result", ok: true, npc: true, species: national });
    } catch (error) {
      if (!(error instanceof ActionError)) throw error;
      return ch.send({ t: "snag", op: "result", ok: false, npc: true, species: national, why: error.why, text: error.message });
    }
  };

  /* ---- 聊天 ---- */
  h.chat = (ch, msg) => ch.manager.chat(ch, msg);
  h.safety = () => {}; // The authenticated save already updated authoritative rules.
  h.gemblem = (ch, msg) => ch.manager.guilds.setEmblem(ch, msg.e);
  h.mart = mart;
  h.party = (ch, msg) => ch.manager.parties.handle(ch, msg);
  h.friends = () => {}; // Client subscription lists are not location or consent evidence.

  h.toggles = (ch, msg) => ch.send({ t: "toggles", n: msg.n, off: [] });
  h.pc = (ch) => ch.send({ t: "pc" });
  h.errand = errand;
  h.faction = handleFactionJob;
  h.npc = noteErrandTalk;
  // Both the phone's mail claim and a bag on the ground arrive as "claim".
  const lootOut = (ch, of, run) => {
    try { return run(); } catch (error) {
      if (error instanceof ActionError) return ch.send({ t: "refused", of, why: error.why, text: error.message });
      throw error;
    }
  };
  h.claim = (ch, msg) => (typeof msg.id === "string"
    ? lootOut(ch, "claim", () => ch.manager.loot.claim(ch, msg))
    : ch.manager.mail.claimWs(ch, msg));
  h.drop = (ch, msg) => lootOut(ch, "drop", () => ch.manager.loot.drop(ch, msg));
  h.collector = (ch, msg) => lootOut(ch, "collector", () => {
    const receipt = buyCreature(ch, msg);
    ch.send({ t: "settled", ...receipt.entry, quiet: true });
  });
  // Epic quests and ground items are the two channels the native client waits
  // on without a promise: an exception there left the panel silent forever, so
  // both answer with their own "no" shape instead of dropping the request.
  h.quest = (ch, msg) => {
    try { return questHandle(ch, msg); } catch (error) {
      if (error instanceof ActionError) {
        return ch.send({ t: "quest", op: "no", quest: msg.quest, stage: msg.stage, why: error.why, text: error.message });
      }
      throw error;
    }
  };
  h.w = (ch, msg) => {
    try { return worldItem(ch, msg); } catch (error) {
      if (error instanceof ActionError) return ch.send({ t: "w", no: { id: msg.id, op: msg.op, why: error.why } });
      throw error;
    }
  };
  h.duel = (ch, msg) => ch.manager.duels.handle(ch, msg);
  h.pvp = (ch, msg) => ch.manager.duels.handle(ch, { ...msg, op: "pvp" });
  h.invite = (ch, msg) => ch.manager.trades.invite(ch, msg);
  h.answer = (ch, msg) => ch.manager.trades.answer(ch, msg);
  h.trade = (ch, msg) => ch.manager.trades.handle(ch, msg);

  h.dig = (ch, msg) => ctx.gathering.handle(ch, msg);
  h.wild = (ch, msg) => ctx.wildLab.handle(ch, msg);
  h.fa = (ch, msg) => ctx.wildLab.commands(ch, msg);

  return h;
}

export const unknownNote = (ch, msg) => {
  ch.ctx.log("unhandled channel message: " + msg.t + (msg.op ? "/" + msg.op : ""));
};
