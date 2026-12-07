import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./store.mjs";

function nowMs() {
  return Date.now();
}

/**
 * One channel connection: the game's WebSocket /ws?region=..&n=..&c=..&...
 * Everything the official Cloudflare worker did for a single player is done here,
 * on this machine, from the world data the client already ships with.
 */
class Channel {
  constructor(conn, req, protocols, ctx) {
    this.conn = conn;
    this.ctx = ctx;
    this.manager = ctx.channels;
    this.protocols = protocols;
    const url = new URL(req.url, "http://127.0.0.1");
    this.url = url;
    this.region = decodeURIComponent(url.searchParams.get("region") || "");
    this.channel = Number(url.searchParams.get("n") ?? 0) || 0;
    this.charId = url.searchParams.get("c") || "";
    this.event = Number(url.searchParams.get("ev") ?? 0) || 0;
    this.seam = url.searchParams.get("seam") === "1";
    this.watch = url.searchParams.get("watch") === "1";
    const key = protocols.find((p) => p.startsWith("key."));
    this.token = key ? key.slice(4) : "";
    this.account = this.ctx.store.findByToken(this.token);
    this.character = this.account ? this.ctx.store.characterOf(this.account, this.charId) : null;
    this.joined = false;
    this.you = 1;
    this.alive = true;
    this.lastBeat = Date.now();
    this.logFile = path.join(dataDir, "logs", this.stamp() + ".log");
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    conn.ontext = (text) => this.onText(text);
    conn.onbinary = () => {};
    conn.onclose = () => {
      this.alive = false;
      this.trace("close", "");
      if (this.manager) this.manager.leave(this, "closed");
      this.ctx.onClose && this.ctx.onClose(this);
    };
    this.trace("open", url.pathname);
    this.ctx.onOpen && this.ctx.onOpen(this);
  }

  stamp() {
    return "ws-" + new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "-" + (this.charId || "x");
  }

  trace(dir, data) {
    if (!this.ctx.trace) return;
    try {
      fs.appendFileSync(this.logFile, (dir === "in" ? "<< " : dir === "out" ? ">> " : "   ") + (typeof data === "string" ? data : JSON.stringify(data)) + "\n");
    } catch {}
  }

  send(msg) {
    if (!this.alive) return;
    this.trace("out", msg.t === "chat" || msg.t === "chatlog" ? { t: msg.t, omitted: true } : msg);
    this.conn.send(JSON.stringify(msg));
  }

  onText(text) {
    if (process.env.WS_DEBUG === "1" && text !== "ping" && text !== "pong") this.ctx.log("ws in " + this.charId + " " + text.slice(0, 60));
    this.lastBeat = Date.now();
    if (text === "pong") return;
    if (text === "ping") {
      /* 客户端每 30s 发一次 ping，8 秒收不到 pong 就判定断线重连。
         这里必须回字面量 pong，否则会看到"隔一会断一次、一直在加入频道"。 */
      if (this.alive) this.conn.send("pong");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg?.t === "chat") {
      this.trace("in", { t: "chat", omitted: true });
    } else if (msg?.t === "party" && (msg.op === "join" || msg.op === "sign")) {
      // Party recruitment passwords must not be copied into wire traces.
      const { pw, ad, ...publicPacket } = msg;
      const publicAd = ad && typeof ad === "object" ? Object.fromEntries(Object.entries(ad).filter(([key]) => key !== "pw")) : undefined;
      this.trace("in", { ...publicPacket, ...(publicAd ? { ad: publicAd } : {}) });
    } else if (msg?.t === "join" && msg.grp !== undefined) {
      const { grp, ...publicPacket } = msg;
      this.trace("in", publicPacket);
    } else this.trace("in", msg);
    try {
      this.handle(msg);
    } catch (e) {
      this.ctx.log("channel error: " + (e && e.stack ? e.stack : e));
    }
  }

  handle(msg) {
    if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;
    const t = msg.t;
    if (t !== "join" && !this.joined) return;
    if (!this.account || this.account.token !== this.token || !this.ctx.store.characterOf(this.account, this.charId)) {
      // Say why: a silent 1008 looks like a lost join from the client side.
      this.ctx.log("channel refused " + this.charId + ": account=" + (this.account ? this.account.user : "none") +
        " token=" + (this.account && this.account.token === this.token ? "ok" : "stale"));
      this.conn.close(1008, "session expired");
      return;
    }
    const handler = Object.hasOwn(this.ctx.handlers, t) ? this.ctx.handlers[t] : null;
    if (handler) {
      handler(this, msg);
      return;
    }
    this.ctx.unknown(this, msg);
  }

  /* ---------- the messages the client cannot do without ---------- */

  welcome(extra = {}) {
    const ch = this.character;
    const look = extra.look;
    const name = (ch && ch.name) || "Trainer";
    this.joined = true;
    this.send({
      t: "welcome",
      you: this.you,
      n: this.channel,
      region: this.region,
      in: 1,
      ho: 1,
      frames: 0,
      kept: 0,
      roster: [],
      perf: 1,
      bouts: 0,
      now: nowMs(),
      char: this.charId,
      name,
      user: (this.account && this.account.user) || "local",
      mask: 0,
      look: look ?? null,
      roles: [],
      fl: null,
      cc: null,
      gd: null,
      sky: null,
      sw: 0,
      wilds: 0,
      fights: 0,
      rv: 0,
      marks: [],
      pol: null,
      ...extra,
    });
  }
}

export function createChannelFactory(ctx) {
  return (conn, req, protocols) => new Channel(conn, req, protocols, ctx);
}