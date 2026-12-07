import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActionError } from "./settlement.mjs";

const MONTH = 30 * 86400000;
const LIMIT = 3000;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_PENDING = 80;
const accountId = (s) => typeof s === "string" && /^[a-f0-9]{16}$/.test(s);
const charId = (s) => typeof s === "string" && /^[a-f0-9]{12}$/.test(s);
const letterId = (s) => typeof s === "string" && /^[a-f0-9-]{36}$/.test(s);
const userName = (s) => typeof s === "string" && /^[A-Za-z0-9_.-]{3,16}$/.test(s);
const bodyText = (s) => typeof s === "string" && s.length <= 500 && s.trim() && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(s);
const name = (s) => typeof s === "string" && !!s && s.length <= 16 && !/[\u0000-\u001f\u007f]/.test(s);
const fail = (why, text) => { throw new ActionError(why, text); };
const relevant = (row, now) => row.at > now - MONTH;

export class LetterService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "letters.json");
    this.rows = [];
    this.last = new Map();
    this.clock = 0;
    this.locked = false;
    try {
      if (fs.statSync(this.file).size > MAX_FILE) throw Error("letters file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.rows) || data.rows.length > LIMIT || !Number.isSafeInteger(data.clock) || data.clock < 0) throw Error("letter file format");
      const ids = new Set();
      for (const row of data.rows) {
        if (!letterId(row?.id) || ids.has(row.id) || !accountId(row.from) || !accountId(row.to) || row.from === row.to ||
            !userName(row.user) || !name(row.name) || !bodyText(row.text) || !Number.isSafeInteger(row.at) || row.at < 1 || row.at > data.clock ||
            (row.receiver !== undefined && !charId(row.receiver))) throw Error("invalid pending letter");
        ids.add(row.id);
      }
      this.rows = data.rows;
      this.clock = data.clock;
      this.prune();
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.locked = true;
        this.rows = [];
        manager.log("letters: original file kept; inbox inactive: " + error.message);
      }
    }
    const timer = setInterval(() => this.prune(), 60000);
    timer.unref();
  }

  check() { if (this.locked) fail("storage", "信箱暂不可用，原数据已保留。"); }

  replace(rows, clock = this.clock) {
    const text = JSON.stringify({ version: 1, clock, rows });
    if (Buffer.byteLength(text) > MAX_FILE) fail("full", "信箱容量已满，请稍后再发。");
    fs.writeFileSync(this.file + ".tmp", text);
    fs.renameSync(this.file + ".tmp", this.file);
    this.rows = rows;
    this.clock = clock;
  }

  prune() {
    if (this.locked) return;
    const now = Date.now(), data = this.rows.filter((row) => relevant(row, now));
    if (data.length === this.rows.length) return;
    try { this.replace(data); } catch (error) { this.locked = true; this.manager.log("letters: pruning stopped: " + error.message); }
  }

  send(account, request) {
    this.check();
    const char = this.store.characterOf(account, request?.char);
    if (!char || !name(char.name)) fail("character", "请先选中自己的角色。");
    const to = typeof request?.to === "string" && request.to.length <= 20 ? request.to.trim().replace(/^@/, "") : "";
    if (!userName(to) || request.react !== undefined) fail("type", "目前只支持给单个好友发文字信笺。");
    const other = this.store.findByName(to);
    if (!other || other === account || !this.manager.friends.areFriends(account, other)) fail("friends", "只有互相确认的好友可以收信。");
    if (!this.manager.socialRules.allows({ account, character: char }, other, "letters")) fail("privacy", "该好友暂不接收此信笺。");
    const text = request.text;
    if (!bodyText(text)) fail("text", "信笺正文需要 1～500 个字符。");
    const now = Date.now();
    if (now < (this.last.get(account.id) ?? 0)) fail("rate", "发送太快，请稍候。");
    const rows = this.rows.filter((row) => relevant(row, now));
    if (rows.length >= LIMIT || rows.filter((row) => row.to === other.id).length >= MAX_PENDING) fail("full", "收件箱待收信笺已满，请稍后再发。");
    const at = Math.max(now, this.clock + 1);
    const item = { id: randomUUID(), from: account.id, to: other.id, user: account.user, name: char.name, text: text.trim(), at };
    this.replace([...rows, item], at);
    this.last.set(account.id, now + 1200);
    this.manager.friends.notify(other, { t: "letter" });
    return { ok: true, id: item.id };
  }

  pull(account, character) {
    this.check();
    const now = Date.now();
    const people = new Map(Object.values(this.store.accounts.users).map((row) => [row.id, row]));
    const available = this.rows.filter((row) => row.to === account.id && relevant(row, now) &&
      this.manager.socialRules.allows(people.get(row.from), { account, character }, "letters") &&
      (!row.receiver || row.receiver === character.id || !this.store.characterOf(account, row.receiver))).slice(0, 30);
    if (available.some((row) => row.receiver !== character.id)) {
      const ids = new Set(available.map((row) => row.id));
      this.replace(this.rows.map((row) => ids.has(row.id) ? { ...row, receiver: character.id } : row));
    }
    return { ok: true, letters: available.map(({ id, user, name, text, at }) => ({ id, user, name, text, at })) };
  }

  ack(account, character, ids) {
    this.check();
    if (!Array.isArray(ids) || ids.length > 30 || !ids.every(letterId)) fail("ids", "确认编号无效。");
    const log = this.store.readSave(account, character.id, "MAIN")?.data?.phone?.log;
    const wanted = new Set(ids);
    const accepted = new Set(this.rows.filter((row) => row.to === account.id && row.receiver === character.id && wanted.has(row.id) &&
      Array.isArray(log) && log.some((entry) => entry?.k === "chat" && entry.who === "@" + row.user && entry.irl === row.at && entry.text === row.text && !entry.me))
      .map((row) => row.id));
    if (accepted.size) this.replace(this.rows.filter((row) => !accepted.has(row.id)));
    return { ok: true, acked: [...accepted] };
  }
}
