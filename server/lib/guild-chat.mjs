import { randomUUID } from "node:crypto";

const admin = new Set(["create", "invite", "join", "leave", "leader", "kick", "emblem", "uninvite"]);
const scope = /^\/(?:guild|gu)(?:\s+|$)/i;
export const isWhisper = (value) => typeof value === "string" && /^\s*\/(?:w|whisper)(?:\s|$)/i.test(value);
const privateLine = /^\s*\/(?:w|whisper)\s+@([A-Za-z0-9_.-]{3,16})\s+([\s\S]*)$/i;

// The auxiliary connection is per character. Re-check live world and guild
// membership on every delivery; neither socket configuration nor client labels
// convey membership after a logout, move to a preview channel, or guild change.
export class GuildChat {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.links = new Map();
  }

  actor(link) {
    const { account, token, char, key } = link;
    if (account.token !== token || !this.store.characterOf(account, char)) return null;
    const peer = this.manager.parties.live.get(key);
    if (!this.manager.parties.current(peer) || peer.token !== token || peer.wildLab || peer.event || peer.watch || peer.seam) return null;
    return peer;
  }

  open(conn, url, protocols) {
    const token = protocols.find((s) => s.startsWith("key."))?.slice(4);
    const account = this.store.findByToken(token), char = url.searchParams.get("c");
    if (!account || !this.store.characterOf(account, char)) return conn.close(1008, "invalid chat session");
    const key = account.id + ":" + char;
    const previous = this.links.get(key);
    if (previous) previous.conn.close(1000, "chat replaced");
    const link = { conn, account, token, char, key };
    this.links.set(key, link);
    conn.onclose = () => { if (this.links.get(key) === link) this.links.delete(key); };
    conn.ontext = (raw) => {
      if (account.token !== token || !this.store.characterOf(account, char)) return conn.close(1008, "session expired");
      if (raw === "ping") return conn.send("pong");
      if (typeof raw !== "string" || raw.length > 4096) return;
      let data;
      try { data = JSON.parse(raw); } catch { return; }
      if (data?.t === "say") this.say(link, data);
    };
  }

  whisper(peer, raw, note) {
    const ordinary = (c) => this.manager.parties.current(c) && c.shown && c.account.token === c.token &&
      !c.hidePresence && !c.wildLab && !c.event && !c.watch && !c.seam;
    if (!ordinary(peer)) return note("请先让当前角色进入普通多人频道并保持可见。");
    if (!this.manager.socialRules.talks(peer.account)) return note("当前账号的隐私规则已关闭聊天输入。");
    const now = Date.now();
    if (now < (peer.nextWhisper ?? 0)) return;
    peer.nextWhisper = now + 350;
    const parsed = raw.length <= 240 ? privateLine.exec(raw) : null;
    const text = parsed?.[2].replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (!text || text.length > 200 || text.startsWith("/")) return note("用 /w @账号 正文 向在线好友私聊（1～200 字）。");
    const account = this.store.findByName(parsed[1]);
    const unavailable = () => note("此好友当前不可接收私聊。");
    if (!account || account.id === peer.account.id || !this.manager.friends.areFriends(peer.account, account)) return unavailable();
    const candidates = account.characters.map((char) => this.manager.parties.live.get(account.id + ":" + char.id))
      .filter((candidate) => this.manager.parties.current(candidate));
    if (candidates.length !== 1 || !ordinary(candidates[0]) || !this.manager.socialRules.allows(peer, candidates[0], "whisper")) return unavailable();
    const target = candidates[0];
    const line = { t: "chat", w: 1, id: randomUUID(), user: peer.account.user, name: peer.character.name, text };
    const sameChannel = peer.region === target.region && peer.channel === target.channel;
    // The world's public chat and replay path never sees either delivery.
    target.send({ ...line, from: sameChannel ? peer.you : -1 });
    peer.send({ ...line, from: peer.you, to: "@" + account.user });
  }

  say(link, msg) {
    const note = (text) => link.conn.send({ t: "sys", text });
    const peer = this.actor(link);
    if (!peer) return note("请先让当前角色进入普通多人频道。");
    if (isWhisper(msg.text)) return this.whisper(peer, msg.text, note);
    const now = Date.now();
    if (now < (peer.nextGuildChat ?? 0)) return;
    peer.nextGuildChat = now + 350;
    if (typeof msg.text !== "string" || msg.text.length > 240 || !scope.test(msg.text)) {
      return note("专用聊天连接目前只接公会文字消息。");
    }
    const text = msg.text.replace(scope, "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    // The bundled client routes these two management commands to this socket.
    if (/^(?:kick|uninvite)(?:\s|$)/i.test(text)) return this.manager.guilds.command(peer, "/guild " + text, note);
    if (!this.manager.socialRules.talks(peer.account)) return note("当前账号的隐私规则已关闭聊天输入。");
    if (!text || text.length > 200 || text.startsWith("/") || admin.has(text.split(/\s+/, 1)[0].toLowerCase())) {
      return note("请输入 1～200 字公会正文；管理操作请在公会页执行。");
    }
    const guild = this.manager.guilds.groupOf(link.key);
    if (!guild) return note("当前角色尚未加入公会。");
    const gd = this.manager.guilds.badge(peer);
    const line = { t: "chat", ch: "u", id: randomUUID(), user: peer.account.user, name: peer.character.name, text, ...(gd ? { gd } : {}) };
    for (const key of guild.members) {
      const recipient = this.links.get(key);
      const target = recipient && this.actor(recipient);
      if (!target || !this.manager.socialRules.allows(peer, target, "guild")) continue;
      recipient.conn.send(recipient === link ? { ...line, me: true } : line);
    }
  }
}
