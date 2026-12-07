import { randomUUID } from "node:crypto";

/*
 * Player battles are the clients' business: the server only carries messages
 * between the two sides. Pairs are keyed by account and character, not by the
 * temporary roster number, so a number change cannot break a running duel.
 */
export class DuelService {
  constructor(manager) {
    this.manager = manager;
    this.pairs = new Map(); // id -> { a: key, b: key }
  }

  keyOf(session) {
    return (session?.account?.id ?? "?") + ":" + (session?.charId ?? "?");
  }

  byKey(key) {
    return this.manager.parties.live.get(key) ?? null;
  }

  sessions() {
    return [...this.manager.parties.live.values()].filter(Boolean);
  }

  findTarget(id) {
    return this.sessions().find((row) => row.you === id || row.charId === id || row.account?.user === id) ?? null;
  }

  peerOf(pair, key) {
    const other = pair.a === key ? pair.b : pair.a;
    return other ? this.byKey(other) : null;
  }

  handle(session, msg) {
    const op = msg?.op;
    if (typeof op !== "string") return;
    const key = this.keyOf(session);
    if (op === "challenge" || op === "confront" || op === "arrest") {
      const target = this.findTarget(msg.to);
      if (!target || target === session) {
        return session.send({ t: "refused", of: "duel", why: "target", text: "找不到这位对手。" });
      }
      const id = randomUUID();
      this.pairs.set(id, { a: key, b: this.keyOf(target) });
      const timer = setTimeout(() => this.pairs.delete(id), 6 * 3600 * 1000);
      if (typeof timer.unref === "function") timer.unref();
      const forward = op === "challenge"
        ? { t: "duel", op: "challenged", id, from: session.you, rules: msg.rules ?? {} }
        : { t: "duel", op, id, from: session.you };
      return target.send(forward);
    }
    if (op === "answer" || op === "d" || op === "ready" || op === "end" || op === "ball") {
      const pair = this.pairs.get(msg.id);
      const peer = pair ? this.peerOf(pair, key) : null;
      if (!peer) return session.send({ t: "refused", of: "duel", why: "peer", text: "对手不在线。" });
      if (op === "answer") return peer.send({ t: "duel", op: "answer", id: msg.id, ok: msg.ok === true, from: session.you });
      return peer.send({ t: "duel", ...msg, from: session.you });
    }
    if (op === "pvp") {
      for (const pair of this.pairs.values()) {
        if (pair.a !== key && pair.b !== key) continue;
        const peer = this.peerOf(pair, key);
        if (peer) return peer.send({ t: "pvp", p: msg.p, from: session.you });
        break;
      }
    }
  }
}
