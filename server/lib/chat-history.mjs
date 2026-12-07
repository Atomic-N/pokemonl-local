import fs from "node:fs";
import path from "node:path";

export const CHAT_RETENTION_MS = 24 * 60 * 60 * 1000;
const LIMIT = 600;
const PER_CHANNEL = 40;
const FILE_LIMIT = 1024 * 1024;
const channelKey = /^world:[a-z0-9-]{1,55}:[1-9]\d{0,2}$/;
const text = (s, n) => typeof s === "string" && !!s && s.length <= n && !/[\u0000-\u001f\u007f]/.test(s);
const eligible = (row) => row && channelKey.test(row.key) && /^[a-f0-9-]{36}$/.test(row.id) &&
  text(row.name, 16) && text(row.user, 16) && text(row.text, 240) && !row.text.startsWith("/") &&
  Number.isSafeInteger(row.at) && row.at > 0;
const retained = (row, now) => row.at > now - CHAT_RETENTION_MS && row.at <= now;

export class ChatHistory {
  constructor(dir, log) {
    this.file = path.join(dir, "recent-chat.json");
    this.log = log;
    this.rows = [];
    this.locked = false;
    try {
      if (fs.statSync(this.file).size > FILE_LIMIT) throw new Error("history file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.rows) || data.rows.length > LIMIT || !data.rows.every(eligible)) throw new Error("history file format");
      this.rows = data.rows.filter((row) => retained(row, Date.now()));
      if (this.rows.length !== data.rows.length) this.write(this.rows);
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.locked = true;
        this.rows = [];
        log("chat history: original file kept; persistence inactive: " + error.message);
      }
    }
    const timer = setInterval(() => this.prune(), 60000);
    timer.unref();
  }

  prune(now = Date.now()) {
    if (this.locked) return;
    const rows = this.rows.filter((row) => retained(row, now));
    if (rows.length === this.rows.length) return;
    try { this.write(rows); this.rows = rows; }
    catch (error) { this.locked = true; this.log("chat history: prune inactive: " + error.message); }
  }

  key(session) {
    if (!session.joined || session.wildLab || session.event || session.watch || session.seam) return null;
    const key = session.region + ":" + session.channel;
    return channelKey.test(key) ? key : null;
  }

  write(rows) {
    fs.writeFileSync(this.file + ".tmp", JSON.stringify({ version: 1, rows }));
    fs.renameSync(this.file + ".tmp", this.file);
  }

  append(session, message, now) {
    const key = this.key(session);
    if (!key || this.locked) return;
    const row = { key, id: message.id, name: message.name, user: message.user, text: message.text, at: now };
    if (!eligible(row)) return;
    let count = 0;
    const recent = [row, ...this.rows.slice().reverse()].filter((old) => retained(old, now) && (old.key !== key || ++count <= PER_CHANNEL));
    const rows = recent.slice(0, LIMIT).reverse();
    try { this.write(rows); this.rows = rows; }
    catch (error) {
      this.locked = true;
      this.log("chat history: could not write; live chat remains active: " + error.message);
    }
  }

  replay(session, now = Date.now()) {
    const key = this.key(session);
    return key ? this.rows.filter((row) => row.key === key && retained(row, now)).slice(-PER_CHANNEL)
      .map(({ key: _, ...row }) => row) : [];
  }
}
