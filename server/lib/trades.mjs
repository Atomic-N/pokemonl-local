import { randomUUID } from "node:crypto";
import { ActionError } from "./settlement.mjs";
import { isDeepStrictEqual } from "node:util";
import { decodeTradeMon, sourceTradeMon, applyTradeMon, tradeBadges, recordTradeOwnership } from "./trade-mon.mjs";

const COMMON = new Set(["pokeBall", "greatBall", "ultraBall", "potion", "superPotion", "hyperPotion", "fullRestore", "antidote", "paralyzeHeal", "ether"]);
const CASH = 2 ** 31 - 1;
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const amount = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const fail = (text) => { throw new ActionError("trade", text); };
function lotOf(raw) {
  if (!object(raw) || Object.keys(raw).some((k) => !["items", "mons", "money"].includes(k))) fail("报价格式无效。");
  const mon = raw.mons === undefined ? undefined : decodeTradeMon(raw.mons);
  const money = raw.money ?? 0;
  if (!amount(money, CASH)) fail("现钱金额无效。");
  const entries = raw.items === undefined ? [] : object(raw.items) ? Object.entries(raw.items) : null;
  if (!entries || entries.length > COMMON.size || entries.some(([k, n]) => !COMMON.has(k) || !amount(n, 9999) || !n)) {
    fail("只支持常用消耗品；请检查道具及数量。");
  }
  return { ...(money ? { money } : {}), ...(entries.length ? { items: Object.fromEntries(entries) } : {}), ...(mon ? { mons: [mon] } : {}) };
}

function verify(save, lot) {
  const data = save?.data;
  if (!data || !object(data.bag) || !object(data.progress) || !amount(data.progress.money, CASH)) fail("请先存档后再交换。");
  if ((lot.money ?? 0) > data.progress.money) fail("存档中的现钱不足。");
  for (const [id, n] of Object.entries(lot.items ?? {})) {
    if (!amount(data.bag[id], 9999) || data.bag[id] < n) fail("存档背包中的报价道具不足。");
  }
}

function prepare(account, char, base, from, to, id, incoming) {
  verify(base, from);
  const data = structuredClone(base.data), authority = structuredClone(base.authority ?? {});
  const money = (to.money ?? 0) - (from.money ?? 0), cash = data.progress.money + money;
  if (!amount(cash, CASH)) fail("交换后的现钱超限。");
  data.progress.money = cash;
  const items = {};
  const names = new Set([...Object.keys(from.items ?? {}), ...Object.keys(to.items ?? {})]);
  for (const key of names) {
    const n = (to.items?.[key] ?? 0) - (from.items?.[key] ?? 0);
    const have = data.bag[key] ?? 0, next = have + n;
    if (!amount(have, 9999) || !amount(next, 9999)) fail("交换后的背包数量超限。");
    if (!n) continue;
    items[key] = n;
    if (next === 0) delete data.bag[key]; else data.bag[key] = next;
  }
  const delta = { ...(money ? { money } : {}), ...(Object.keys(items).length ? { items } : {}),
    ...applyTradeMon(data, from.mons?.[0], incoming, tradeBadges(base)) };
  recordTradeOwnership(authority, delta);
  if (!Number.isSafeInteger(base.rev) || base.rev >= Number.MAX_SAFE_INTEGER) fail("存档版本无效。");
  const at = Date.now(), entry = { id: randomUUID(), why: "a trade", delta, rev: base.rev + 1 };
  data.ledger = [...(Array.isArray(data.ledger) ? data.ledger : []).slice(-63), { ...entry, at }];
  const receipt = { key: "trade:" + id, fingerprint: id, entry, reply: null };
  authority.receipts = [...(authority.receipts ?? []).slice(-63), receipt];
  return { journal: { account, char, base: base.rev, next: { ...base, data, authority, rev: entry.rev, at }, receipt: entry.id }, entry };
}

export class TradeService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.active = new Map();
    this.invitations = new Map();
  }

  together(a, b) {
    return this.manager.parties.current(a) && this.manager.parties.current(b) && a.shown && b.shown && a.account !== b.account &&
      !a.wildLab && !b.wildLab && !a.event && !b.event && !a.watch && !b.watch && !a.seam && !b.seam &&
      a.channel === b.channel && a.region === b.region && a.place === b.place &&
      Math.hypot(a.a[0] - b.a[0], a.a[1] - b.a[1]) <= 8;
  }

  no(session, text, why = "offer") { session.send({ t: "refused", of: "trade", why, text }); }

  invite(session, msg) {
    if (msg.kind !== "trade") return;
    const group = this.manager.channels.get(this.manager.key(session.region, session.channel));
    const to = group?.members.get(msg.to);
    if (!this.together(session, to) || this.active.has(session) || this.active.has(to)) return this.no(session, "只能邀请同图且附近的空闲角色。", "invite");
    if (!this.manager.socialRules.allows(session, to, "trade")) return this.no(session, "该角色暂不接收此交换邀请。", "invite");
    const now = Date.now();
    if (now < (session.nextTradeInvite ?? 0)) return;
    session.nextTradeInvite = now + 1500;
    for (const [id, old] of this.invitations) {
      if (old.until <= now || old.from === session) this.invitations.delete(id);
    }
    if ([...this.invitations.values()].filter((x) => x.to === to).length >= 3) return this.no(session, "对方有待处理的邀请。", "invite");
    const id = randomUUID();
    this.invitations.set(id, { from: session, to, until: now + 30000 });
    to.send({ t: "invite", id, kind: "trade", name: session.character.name });
  }

  answer(session, msg) {
    const invite = this.invitations.get(msg.id);
    if (!invite || invite.to !== session) return this.no(session, "交换邀请已失效。", "invite");
    this.invitations.delete(msg.id);
    const { from, to } = invite;
    const yes = msg.ok === true && invite.until > Date.now() && !this.active.has(from) && !this.active.has(to) && this.together(from, to) && this.manager.socialRules.allows(from, to, "trade");
    from.send({ t: "answer", kind: "trade", ok: yes, name: to.character.name });
    if (!yes) return;
    const state = { id: randomUUID(), peers: [from, to], lot: [{}, {}], shown: [undefined, undefined], locked: [false, false], confirmed: [null, null], serial: [0, 0] };
    this.active.set(from, state); this.active.set(to, state);
    state.timer = setTimeout(() => this.close(state, "timeout"), 120000);
    state.timer.unref();
    const badges = state.peers.map((peer) => tradeBadges(this.saved(peer)));
    for (const [i, peer] of state.peers.entries()) peer.send({ t: "trade", op: "open", id: state.id,
      name: state.peers[1 - i].character.name, badges: [badges[i], badges[1 - i]] });
  }

  sync(state) {
    for (const [i, peer] of state.peers.entries()) peer.send({ t: "trade", op: "state", id: state.id,
      locked: [state.locked[i], state.locked[1 - i]], confirmed: [state.confirmed[i] !== null, state.confirmed[1 - i] !== null] });
  }

  close(state, reason) {
    clearTimeout(state.timer);
    for (const peer of state.peers) {
      if (this.active.get(peer) === state) this.active.delete(peer);
      peer.send({ t: "trade", op: "closed", id: state.id, why: reason });
    }
  }

  disconnect(session) {
    for (const [id, inv] of this.invitations) if (inv.to === session || inv.from === session) this.invitations.delete(id);
    const trade = this.active.get(session);
    if (trade) this.close(trade, "left");
  }

  moved(session) {
    const state = this.active.get(session);
    if (state && !this.together(...state.peers)) this.close(state, "apart");
  }

  saved(session) { return this.store.readSave(session.account, session.charId, "MAIN"); }

  handle(session, msg) {
    const state = this.active.get(session);
    if (!state) return this.no(session, "当前没有进行中的交换。");
    if (msg.op === "cancel") return this.close(state, "cancel");
    if (!this.together(...state.peers)) return this.close(state, "apart");
    const side = state.peers.indexOf(session), other = state.peers[1 - side];
    try {
      if (msg.op === "offer") {
        if (!Number.isSafeInteger(msg.n) || msg.n <= state.serial[side]) return;
        const lot = lotOf(msg.lot);
        const saved = this.saved(session);
        verify(saved, lot);
        const mon = sourceTradeMon(saved, lot.mons?.[0]);
        const show = mon ? [mon] : [];
        state.serial[side] = msg.n;
        state.shown[side] = mon;
        state.lot[side] = lot; state.locked = [false, false]; state.confirmed = [null, null];
        session.send({ t: "trade", op: "offer", id: state.id, side: "mine", lot, show, n: msg.n });
        other.send({ t: "trade", op: "offer", id: state.id, side: "them", lot, show });
        this.sync(state);
      } else if (msg.op === "lock" || msg.op === "unlock") {
        state.locked[side] = msg.op === "lock";
        if (!state.locked[side]) state.confirmed = [null, null];
        this.sync(state);
      } else if (msg.op === "confirm") {
        if (!state.locked.every(Boolean) || !state.lot.some((l) => l.money || l.items || l.mons)) fail("双方必须锁定非空交换的报价。");
        if (!Number.isSafeInteger(msg.rev) || this.saved(session)?.rev !== msg.rev) fail("存档版本已变更，请重新确认。");
        state.confirmed[side] = msg.rev;
        if (state.confirmed.some((v) => v === null)) return this.sync(state);
        const saves = state.peers.map((peer) => this.saved(peer));
        if (saves.some((save, i) => save?.rev !== state.confirmed[i])) fail("有人在确认后变更了存档，请重新核对交换。");
        const mons = saves.map((save, i) => sourceTradeMon(save, state.lot[i].mons?.[0]));
        if (mons.some((mon, i) => !isDeepStrictEqual(mon, state.shown[i]))) fail("报价个体已经变化，请重新选择并确认。");
        const rows = state.peers.map((p, i) => prepare(p.account.id, p.charId, saves[i], state.lot[i], state.lot[1 - i], state.id, mons[1 - i]));
        if (!this.store.pairJournal.publish(rows.map((r) => r.journal))) this.manager.log("trade journal awaiting recovery: " + state.id);
        for (const [i, p] of state.peers.entries()) p.send({ t: "settled", ...rows[i].entry });
        this.close(state, "done");
      } else this.no(session, "未知交换操作。");
    } catch (error) {
      state.confirmed = [null, null];
      if (msg.op === "offer") {
        state.locked = [false, false];
        session.send({ t: "trade", op: "offer", id: state.id, side: "mine", lot: state.lot[side], show: [], n: msg.n });
      }
      if (!(error instanceof ActionError)) this.manager.log("trade settlement failed before commit: " + (error.code || "unknown"));
      for (const p of state.peers) this.no(p, error instanceof ActionError ? error.message : "交换尚未结算，请检查存档后重试。");
      this.sync(state);
    }
  }
}
