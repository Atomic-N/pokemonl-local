/* M1: real channel membership, presence, movement and chat broadcasts. */

import { PartyService } from "./parties.mjs";
import { ChatHistory } from "./chat-history.mjs";
import { FriendService } from "./friends.mjs";
import { LetterService } from "./letters.mjs";
import { GuildService } from "./guilds.mjs";
import { GuildChat, isWhisper } from "./guild-chat.mjs";
import { SocialRules } from "./social-rules.mjs";
import { MailService } from "./mail.mjs";
import { StallService } from "./stalls.mjs";
import { marksFor } from "./world-items.mjs";
import { LootService } from "./loot.mjs";
import { DuelService } from "./duels.mjs";
import { TradeService } from "./trades.mjs";
import { randomUUID } from "node:crypto";

const MAX_TEXT = 240;
const MAX_COORD = 1000000;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORD;
}
function cleanTuple(value, length) {
  if (!Array.isArray(value) || value.length < length) return null;
  const out = value.slice(0, length);
  for (let i = 0; i < length; i++) if (!finite(out[i])) return null;
  return out;
}
function cleanJson(value, fallback, maxBytes = 12000) {
  if (value === undefined) return fallback;
  try {
    const text = JSON.stringify(value);
    return text && Buffer.byteLength(text) <= maxBytes ? value : fallback;
  } catch {
    return fallback;
  }
}
function cleanParty(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 6).flatMap((row) => {
    if (!Array.isArray(row) || !Number.isInteger(row[0]) || !Number.isFinite(row[1])) return [];
    const national = Math.max(0, Math.min(20000, row[0]));
    const level = Math.max(1, Math.min(100, Math.floor(row[1])));
    return [[national, level, ...(typeof row[2] === "string" ? [row[2].slice(0, 24)] : [])]];
  });
}
function cleanText(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_TEXT) : "";
}

export class ChannelManager {
  constructor(log, store) {
    this.log = log || (() => {});
    this.channels = new Map();
    this.parties = new PartyService(this, store);
    this.chatHistory = new ChatHistory(store.dir, this.log);
    this.friends = new FriendService(this, store);
    this.socialRules = new SocialRules(this, store);
    this.letters = new LetterService(this, store);
    this.guilds = new GuildService(this, store);
    this.guildChat = new GuildChat(this, store);
    this.trades = new TradeService(this, store);
    this.mail = new MailService(this, store);
    this.stalls = new StallService(this, store);
    this.loot = new LootService(this, store);
    this.duels = new DuelService(this);
  }

  key(region, n) { return region + ":" + n; }

  channelFor(session) {
    const key = this.key(session.region, session.channel);
    let channel = this.channels.get(key);
    if (!channel) {
      channel = { key, region: session.region, n: session.channel, cap: 120, nextId: 1, members: new Map() };
      this.channels.set(key, channel);
    }
    return channel;
  }

  allocate(channel) {
    for (let i = 0; i < 100000; i++) {
      const id = channel.nextId++;
      if (channel.nextId > 0x7fffffff) channel.nextId = 1;
      if (!channel.members.has(id)) return id;
    }
    return 0;
  }

  record(session) {
    const gd = this.guilds.badge(session);
    return {
      ...(gd ? { gd } : {}),
      id: session.you,
      user: session.account.user,
      char: session.character.id,
      name: session.character.name,
      place: session.place,
      look: session.look,
      party: session.party,
      card: session.card,
      inParty: !!session.partyGroup,
      sign: this.parties.signOf(session),
      lg: session.lg,
      a: session.a,
      m: session.m,
      outs: session.outs,
      ou: session.ou,
    };
  }

  broadcast(channel, packet, exceptId = 0, place = null) {
    for (const member of channel.members.values()) {
      if (!member.joined || member.you === exceptId) continue;
      if (place !== null && member.place !== place) continue;
      member.send(packet);
    }
  }

  statePacket(session) {
    return {
      t: "s",
      id: session.you,
      a: session.a,
      m: session.m,
      outs: session.outs,
      ou: session.ou,
      ts: session.ts,
      v: session.v,
      mv: session.mv,
      fx: session.fx,
    };
  }

  join(session, msg) {
    if (session.joined) return;
    if (!session.account || !session.character) {
      session.conn.close(1008, "bad account");
      return;
    }
    if (Number(msg.v) !== 6) {
      session.conn.close(1002, "protocol");
      return;
    }
    if (this.wildLab && !this.wildLab.admit(session)) return;
    /* A character has one live connection. Replace the old one before allocating a new id. */
    for (const channel of this.channels.values()) {
      for (const member of [...channel.members.values()]) {
        if (member.character.id === session.character.id && member !== session) {
          this.leave(member, "replaced");
          try { member.conn.close(1000, "replaced"); } catch {}
        }
      }
    }
    const channel = this.channelFor(session);
    if (channel.members.size >= channel.cap) {
      session.conn.close(1008, "channel full");
      return;
    }
    const id = this.allocate(channel);
    if (!id) {
      session.conn.close(1008, "no ids");
      return;
    }
    session.you = id;
    session.place = typeof msg.place === "string" && msg.place ? msg.place.slice(0, 160) : session.region;
    session.a = cleanTuple(msg.a, 5) || [0, 0, 0, 0, 0];
    session.m = cleanJson(msg.m, null, 4000);
    session.outs = cleanJson(msg.outs, [], 12000);
    session.ou = cleanJson(msg.ou, [], 4000);
    session.look = cleanJson(msg.look, null, 12000);
    session.hidePresence = msg.hide === 1 || msg.hide === true || msg.tg === 1;
    session.party = cleanParty(msg.party);
    session.card = cleanJson(msg.card, null, 8000);
    session.lg = typeof msg.lg === "string" ? msg.lg.slice(0, 12) : "";
    session.fx = cleanJson(msg.fx, null, 8000);
    session.shown = false;
    session.friendArrived = false;
    session.joined = true;
    channel.members.set(id, session);
    this.parties.attach(session);
    this.friends.schedulePresence(session.account);
    const roster = [...channel.members.values()].filter((m) => m.you !== id).map((m) => this.record(m));
    const gd = this.guilds.badge(session);
    const region = String(session.region ?? "").replace(/^world:/, "");
    let marks = [];
    try {
      const saved = this.store.readSave(session.account, session.charId, "MAIN");
      marks = marksFor(saved?.data, region);
    } catch { marks = []; }
    // sw: 1 tells the client this world hands out ground items; marks replays
    // the ones this character already took so they do not reappear.
    session.welcome({ roster, ...(gd ? { gd } : {}), ...(session.wildLab ? { wilds: 1 } : {}), sw: 1, marks });
    this.parties.sync(session.partyGroup);
    if (this.chatHistory.key(session)) session.send({ t: "chatlog", lines: this.chatHistory.replay(session).filter((line) =>
      this.socialRules.allows(this.socialRules.store.findByName(line.user), session, "local")) });
    this.broadcast(channel, { t: "roster", add: [this.record(session)] }, id);
    for (const member of channel.members.values()) {
      if (member.you !== id && member.shown && member.place === session.place) session.send(this.statePacket(member));
    }
    this.log("join: " + session.account.user + " " + session.character.name + " -> " + channel.key + " #" + id);
  }

  leave(session, reason = "closed") {
    if (!session.joined) return;
    session.joined = false;
    session.ctx?.gathering?.release(session);
    this.wildLab?.release(session, "closed", false);
    this.parties.disconnect(session);
    this.friends.schedulePresence(session.account);
    this.trades.disconnect(session);
    const channel = this.channels.get(this.key(session.region, session.channel));
    if (channel) {
      channel.members.delete(session.you);
      this.broadcast(channel, { t: "roster", del: [session.you] });
      if (!channel.members.size) this.channels.delete(channel.key);
    }
    this.log("leave: " + (session.account?.user || "?") + " " + reason);
  }

  arrived(session) {
    if (!session.joined) return;
    session.shown = true;
    if (!session.friendArrived) {
      session.friendArrived = true;
      this.friends.schedulePresence(session.account);
    }
    const channel = this.channels.get(this.key(session.region, session.channel));
    if (channel) this.broadcast(channel, this.statePacket(session), session.you, session.place);
  }

  place(session, msg) {
    if (!session.joined || typeof msg.place !== "string" || !msg.place) return;
    if (session.place !== msg.place.slice(0, 160)) {
      session.ctx?.gathering?.release(session);
      this.wildLab?.release(session, "moved");
    }
    session.place = msg.place.slice(0, 160);
    session.a = cleanTuple(msg.a, 5) || session.a;
    session.shown = false;
    const channel = this.channels.get(this.key(session.region, session.channel));
    if (channel) {
      this.broadcast(channel, { t: "roster", upd: [{ id: session.you, place: session.place }] }, session.you);
      this.broadcast(channel, { t: "roster", add: [this.record(session)] }, session.you, session.place);
    }
  }

  state(session, msg) {
    if (!session.joined) return;
    const a = cleanTuple(msg.a, 5);
    if (!a) return;
    const now = Date.now();
    if (now - (session.lastStateAt || 0) < 35) return;
    session.lastStateAt = now;
    session.a = a;
    session.m = cleanJson(msg.m, session.m, 4000);
    session.outs = cleanJson(msg.outs, session.outs, 12000);
    session.ou = cleanJson(msg.ou, session.ou, 4000);
    session.ts = finite(msg.ts) ? msg.ts : now;
    session.v = cleanJson(msg.v, null, 2000);
    session.mv = cleanJson(msg.mv, null, 2000);
    session.fx = cleanJson(msg.fx, session.fx, 8000);
    const channel = this.channels.get(this.key(session.region, session.channel));
    if (channel) this.broadcast(channel, this.statePacket(session), session.you, session.place);
  }

  info(session, msg) {
    if (!session.joined) return;
    if (msg.look !== undefined) session.look = cleanJson(msg.look, session.look, 12000);
    if (msg.party !== undefined) session.party = cleanParty(msg.party);
    if (msg.card !== undefined) session.card = cleanJson(msg.card, session.card, 8000);
    if (msg.desk !== undefined) session.desk = Number(msg.desk) || 0;
    if (msg.cy !== undefined) session.cy = Number(msg.cy) || 0;
    if (msg.lg !== undefined) session.lg = typeof msg.lg === "string" ? msg.lg.slice(0, 12) : "";
    const channel = this.channels.get(this.key(session.region, session.channel));
    if (!channel) return;
    const update = { id: session.you };
    for (const key of ["look", "party", "card", "desk", "cy", "lg", "place"]) {
      if (session[key] !== undefined) update[key] = session[key];
    }
    this.broadcast(channel, { t: "roster", upd: [update] }, session.you);
  }

  chat(session, msg) {
    if (!session.joined) return;
    if (isWhisper(msg.text)) return this.guildChat.whisper(session, msg.text, (text) => session.send({ t: "sys", text }));
    const text = cleanText(msg.text);
    if (!text) return;
    const now = Date.now();
    if (now - (session.lastChatAt || 0) < 250) return;
    session.lastChatAt = now;
    if (/^\/(?:guild|gu)(?:\s|$)/i.test(text) && !msg.w && msg.to === undefined && msg.ch === undefined) {
      this.guilds.command(session, text);
      return;
    }
    if (text.startsWith("/") || msg.w || msg.to !== undefined || (msg.ch !== undefined && msg.ch !== "here")) {
      session.send({ t: "sys", text: "这一路由只发送本频道公开聊天。" });
      return;
    }
    const channel = this.channels.get(this.key(session.region, session.channel));
    if (!channel) return;
    const gd = this.guilds.badge(session);
    const packet = { t: "chat", id: randomUUID(), from: session.you, name: session.character.name, user: session.account.user, text, ...(gd ? { gd } : {}) };
    if (!this.socialRules.talks(session.account)) return session.send({ t: "sys", text: "当前账号的隐私规则已关闭聊天输入。" });
    this.chatHistory.append(session, packet, now);
    for (const peer of channel.members.values()) {
      if (peer.joined && this.socialRules.allows(session, peer, "local")) peer.send(packet);
    }
  }

  channelList(region) {
    const channels = [];
    for (const channel of this.channels.values()) {
      if (channel.region === region && channel.members.size && !this.wildLab?.reserved(region, channel.n)) {
        channels.push({ n: channel.n, count: channel.members.size, wilds: 1 });
      }
    }
    channels.sort((a, b) => a.n - b.n);
    return { region, cap: 120, channels };
  }

  counts() {
    let playing = 0;
    const regions = new Map();
    for (const channel of this.channels.values()) {
      const count = channel.members.size;
      if (!count) continue;
      playing += count;
      regions.set(channel.region, (regions.get(channel.region) || 0) + count);
    }
    return {
      playing,
      channels: this.channels.size,
      regions: [...regions].map(([region, players]) => ({ region, players, label: region.replace(/^world:/, "") })),
    };
  }
}
