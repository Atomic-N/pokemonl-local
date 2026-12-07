import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { ActionError } from "./settlement.mjs";

const LIMIT = 100;
const PENDING_LIMIT = 20;
const MAX_FILE = 4 * 1024 * 1024;
const PRESENCE_GRACE_MS = 850;
const id = (s) => typeof s === "string" && /^[a-f0-9]{16}$/.test(s);
const validCode = (s) => typeof s === "string" && /^#[0-9A-F]{14}$/.test(s);
const pair = (a, b) => a < b ? a + ":" + b : b + ":" + a;
const fail = (why, reason) => { throw new ActionError(why, reason); };

export class FriendService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "friends.json");
    this.rows = new Map();
    this.codes = new Map();
    this.codeOwners = new Map();
    this.presence = new Map();
    this.publishedOnline = new Map();
    this.presenceTimers = new Map();
    this.locked = false;
    try {
      if (fs.statSync(this.file).size > MAX_FILE) throw Error("friend file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.rows)) throw Error("friend file format");
      if (data.codes !== undefined && (!data.codes || typeof data.codes !== "object" || Array.isArray(data.codes))) throw Error("friend code file format");
      for (const [owner, code] of Object.entries(data.codes ?? {})) {
        if (!id(owner) || !validCode(code) || this.codeOwners.has(code)) throw Error("invalid or duplicate friend code");
        this.codes.set(owner, code);
        this.codeOwners.set(code, owner);
      }
      for (const row of data.rows) {
        if (!id(row?.from) || !id(row.to) || row.from === row.to || !["pending", "friend"].includes(row.state) ||
            !Number.isSafeInteger(row.at) || row.at <= 0) throw Error("invalid friend entry");
        const key = pair(row.from, row.to);
        if (this.rows.has(key)) throw Error("duplicate friend entry");
        this.rows.set(key, { from: row.from, to: row.to, state: row.state, at: row.at });
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.locked = true;
        this.rows.clear();
        this.codes.clear();
        this.codeOwners.clear();
        manager.log("friends: could not load; original file preserved: " + error.message);
      }
    }
  }

  areFriends(a, b) { return !this.locked && this.rows.get(pair(a.id, b.id))?.state === "friend"; }

  involved(account) { return [...this.rows.values()].filter((row) => row.from === account.id || row.to === account.id); }

  storeNext(rows, codes = this.codes) {
    const text = JSON.stringify({ version: 1, rows: [...rows.values()], codes: Object.fromEntries(codes) });
    if (Buffer.byteLength(text) > MAX_FILE) throw Error("friend file limit");
    fs.writeFileSync(this.file + ".tmp", text);
    fs.renameSync(this.file + ".tmp", this.file);
    this.rows = rows;
    this.codes = codes;
  }

  codeFor(account) {
    const existing = this.codes.get(account.id);
    if (existing) return existing;
    let code;
    do code = "#" + randomBytes(7).toString("hex").toUpperCase(); while (this.codeOwners.has(code));
    const codes = new Map(this.codes);
    codes.set(account.id, code);
    this.storeNext(this.rows, codes);
    this.codeOwners.set(code, account.id);
    return code;
  }

  visiblePeer(account) {
    const live = account.characters.map((char) => this.manager.parties.live.get(account.id + ":" + char.id))
      .filter((peer) => this.manager.parties.current(peer));
    if (live.length !== 1) return null;
    const peer = live[0];
    if (peer.event || peer.seam || peer.watch || peer.wildLab || peer.hidePresence ||
        !/^world:[a-z0-9-]{1,55}$/.test(peer.region) || !Number.isSafeInteger(peer.channel) || peer.channel < 1) return null;
    return peer;
  }

  online(account) {
    const peer = this.visiblePeer(account);
    if (!peer) return null;
    const place = /^world:[a-z0-9-]{1,55}$/.test(peer.place) ? peer.place : peer.region;
    return { region: peer.region, place, name: peer.character.name, state: "online", n: peer.channel };
  }

  schedulePresence(account) {
    if (!account || this.locked) return;
    clearTimeout(this.presenceTimers.get(account.id));
    // Short channel hops and reconnects should not look like a fresh logon.
    const timer = setTimeout(() => {
      this.presenceTimers.delete(account.id);
      const before = this.publishedOnline.get(account.id);
      const peer = this.visiblePeer(account);
      const visible = peer?.friendArrived === true;
      if (visible) this.publishedOnline.set(account.id, { name: peer.character.name, user: account.user });
      else this.publishedOnline.delete(account.id);
      if (visible === !!before) return;
      const identity = visible ? this.publishedOnline.get(account.id) : before;
      const friends = new Set(this.involved(account).filter((row) => row.state === "friend")
        .map((row) => row.from === account.id ? row.to : row.from));
      if (!friends.size) return;
      const packet = { t: visible ? "online" : "offline", ...identity };
      for (const target of Object.values(this.store.accounts.users)) {
        if (friends.has(target.id)) this.notify(target, packet);
      }
    }, PRESENCE_GRACE_MS);
    timer.unref();
    this.presenceTimers.set(account.id, timer);
  }

  list(account) {
    if (this.locked) fail("storage", "好友存档暂不可用，原文件已保留。");
    const accounts = new Map(Object.values(this.store.accounts.users).map((row) => [row.id, row]));
    const friends = this.involved(account).flatMap((row) => {
      const outgoing = row.from === account.id;
      const other = accounts.get(outgoing ? row.to : row.from);
      if (!other) return [];
      const state = row.state === "friend" ? "friend" : outgoing ? "asked" : "asking";
      const where = state === "friend" ? this.online(other) : null;
      return [{ user: other.user, state, where, name: where?.name ?? other.user }];
    });
    friends.sort((a, b) => a.user.localeCompare(b.user));
    return { ok: true, friends, code: this.codeFor(account) };
  }

  mutate(account, raw, removing) {
    if (this.locked) fail("storage", "好友存档暂不可用，原文件已保留。");
    const value = typeof raw === "string" && raw.length <= 40 ? raw.trim() : "";
    const byCode = !removing && value.startsWith("#");
    let other;
    if (byCode) {
      const code = value.toUpperCase();
      if (!validCode(code)) fail("missing", "好友码无效或暂不可用。");
      const owner = this.codeOwners.get(code);
      other = owner && Object.values(this.store.accounts.users).find((row) => row.id === owner);
      if (!other) fail("missing", "好友码无效或暂不可用。");
    } else {
      const name = value.replace(/^@/, "");
      if (!/^[A-Za-z0-9_.-]{3,16}$/.test(name)) fail("user", "请输入正确的账号名。");
      other = this.store.findByName(name);
      if (!other) fail("missing", "没有找到该账号。");
    }
    if (other.id === account.id) fail("self", "不能给自己发送好友申请。");
    const key = pair(account.id, other.id), existing = this.rows.get(key);
    if (removing) {
      if (existing) { const rows = new Map(this.rows); rows.delete(key); this.storeNext(rows); }
      return { ok: true };
    }
    if (existing?.state === "friend") return { ok: true, user: other.user, state: "friend" };
    if (existing?.from === account.id) return { ok: true, user: other.user, state: "asked" };
    const next = new Map(this.rows);
    if (existing) {
      next.set(key, { ...existing, state: "friend" });
      this.storeNext(next);
      this.notify(other, { t: "friend", user: account.user });
      return { ok: true, user: other.user, state: "friend" };
    }
    if (!this.manager.socialRules.allows(account, other, "friendReq")) {
      if (byCode) fail("missing", "好友码无效或暂不可用。");
      fail("privacy", "该账号暂不接收此好友申请。");
    }
    const mine = this.involved(account), theirs = this.involved(other);
    if (mine.length >= LIMIT || theirs.length >= LIMIT || mine.filter((r) => r.state === "pending" && r.from === account.id).length >= PENDING_LIMIT ||
        theirs.filter((r) => r.state === "pending" && r.to === other.id).length >= PENDING_LIMIT) fail("limit", "好友或等待确认的申请已达上限。");
    next.set(key, { from: account.id, to: other.id, state: "pending", at: Date.now() });
    this.storeNext(next);
    this.notify(other, { t: "friend-request", user: account.user });
    return { ok: true, user: other.user, state: "asked" };
  }

  openPresence(conn, url, protocols) {
    const token = protocols.find((x) => x.startsWith("key."))?.slice(4);
    const account = this.store.findByToken(token), char = url.searchParams.get("c");
    if (!account || !this.store.characterOf(account, char)) return conn.close(1008, "invalid presence session");
    const group = this.presence.get(account.id) ?? new Set();
    if (group.size >= 8) return conn.close(1008, "presence limit");
    const member = { conn, token, char };
    group.add(member);
    this.presence.set(account.id, group);
    // A browser's claims are not a source of friend location; use the world socket.
    conn.ontext = () => {
      if (account.token !== token || !this.store.characterOf(account, char)) conn.close(1008, "session expired");
    };
    conn.onclose = () => {
      group.delete(member);
      if (!group.size) this.presence.delete(account.id);
    };
  }

  notify(account, packet) {
    for (const member of this.presence.get(account.id) ?? []) {
      try {
        if (account.token !== member.token || !this.store.characterOf(account, member.char)) member.conn.close(1008, "session expired");
        else member.conn.send(JSON.stringify(packet));
      } catch { /* durable state is already committed, the next poll recovers it */ }
    }
  }
}
