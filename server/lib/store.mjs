import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PairJournal } from "./pair-journal.mjs";

const DATA = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(import.meta.dirname, "..", "..", "data");

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJson(file, value, durable = false) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp";
  if (durable) {
    const fd = fs.openSync(tmp, "w");
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } else fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
function hash(text) {
  return crypto.createHash("sha256").update("pml:" + text).digest("hex").slice(0, 32);
}
function revOf(file) {
  const saved = readJson(file, null);
  return saved && typeof saved.rev === "number" ? saved.rev : -1;
}

export class Store {
  constructor() {
    this.dir = DATA;
    ensureDir(this.dir);
    this.accountsFile = path.join(this.dir, "accounts.json");
    this.accounts = readJson(this.accountsFile, { users: {} });
    this.migration = [];

    let changed = false;
    for (const account of Object.values(this.accounts.users)) {
      if (!account.id) { account.id = crypto.randomBytes(8).toString("hex"); changed = true; }
    }
    if (changed) this.saveAccounts();
    this.migrateSaves();
    this.pairJournal = new PairJournal(this);
  }

  saveAccounts() { writeJson(this.accountsFile, this.accounts); }

  backupData(reason) {
    const root = path.join(this.dir, "backups");
    ensureDir(root);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dst = path.join(root, reason + "-" + stamp);
    try {
      ensureDir(dst);
      const accounts = path.join(this.dir, "accounts.json");
      if (fs.existsSync(accounts)) fs.copyFileSync(accounts, path.join(dst, "accounts.json"));
      const saves = path.join(this.dir, "saves");
      if (fs.existsSync(saves)) fs.cpSync(saves, path.join(dst, "saves"), { recursive: true });
      return dst;
    } catch { return null; }
  }

  migrateSaves() {
    const savesRoot = path.join(this.dir, "saves");
    if (!fs.existsSync(savesRoot)) return;
    const byChar = new Map();
    const ids = new Set();
    for (const account of Object.values(this.accounts.users)) {
      ids.add(account.id);
      for (const ch of account.characters || []) byChar.set(ch.id, { account, char: ch });
    }
    const moves = [];
    for (const entry of fs.readdirSync(savesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || ids.has(entry.name) || entry.name === "backups") continue;
      const legacyDir = path.join(savesRoot, entry.name);
      if (fs.existsSync(path.join(legacyDir, ".migrated"))) continue;
      for (const sub of fs.readdirSync(legacyDir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const hit = byChar.get(sub.name);
        if (!hit) continue;
        const target = this.saveDir(hit.account, hit.char.id);
        let needs = false;
        try {
          for (const file of fs.readdirSync(path.join(legacyDir, sub.name))) {
            if (!file.endsWith(".json")) continue;
            const src = path.join(legacyDir, sub.name, file);
            const dst = path.join(target, file);
            if (!fs.existsSync(dst) || revOf(src) > revOf(dst)) { needs = true; break; }
          }
        } catch { needs = true; }
        if (needs) moves.push({ from: path.join(legacyDir, sub.name), account: hit.account, char: hit.char, root: legacyDir });
      }
    }
    if (!moves.length) return;
    const backup = this.backupData("save-migration");
    for (const move of moves) {
      const target = this.saveDir(move.account, move.char.id);
      ensureDir(target);
      for (const file of fs.readdirSync(move.from)) {
        if (!file.endsWith(".json")) continue;
        const src = path.join(move.from, file);
        const dst = path.join(target, file);
        if (!fs.existsSync(dst) || revOf(src) > revOf(dst)) fs.copyFileSync(src, dst);
      }
      try { fs.writeFileSync(path.join(move.root, ".migrated"), new Date().toISOString() + "\n"); } catch {}
      this.migration.push({ char: move.char.name, id: move.char.id, from: move.from, to: target, backup });
    }
  }

  findByName(name) {
    const key = String(name || "").toLowerCase();
    for (const [k, v] of Object.entries(this.accounts.users)) if (k === key || v.user.toLowerCase() === key) return v;
    return null;
  }
  findByToken(token) {
    if (!token) return null;
    for (const v of Object.values(this.accounts.users)) if (v.token === token) return v;
    return null;
  }

  createAccount(user, password) {
    const key = String(user).toLowerCase();
    const account = {
      id: crypto.randomBytes(8).toString("hex"),
      user: String(user),
      pass: hash(password || ""),
      token: crypto.randomBytes(18).toString("hex"),
      created: Date.now(),
      characters: [],
      deleted: [],
      roles: [],
    };
    this.accounts.users[key] = account;
    this.saveAccounts();
    ensureDir(path.join(this.dir, "saves", account.id));
    return account;
  }
  checkPassword(account, password) { return account.pass === hash(password || ""); }
  relogin(account) { account.token = crypto.randomBytes(18).toString("hex"); this.saveAccounts(); return account; }
  newCharacter(account, name) {
    const id = crypto.randomBytes(6).toString("hex");
    const character = { id, name: String(name || "Trainer").slice(0, 16), createdAt: Date.now(), savedAt: Date.now() };
    account.characters.push(character);
    this.saveAccounts();
    return character;
  }
  characterOf(account, id) { return account.characters.find((c) => c.id === id) || null; }

  saveDir(account, charId) { return path.join(this.dir, "saves", account.id || account.token, charId); }
  saveFile(account, charId, slot) {
    return path.join(this.saveDir(account, charId), String(slot || "MAIN").replace(/[^\w.-]/g, "_") + ".json");
  }
  readDiskSave(account, charId, slot) { return readJson(this.saveFile(account, charId, slot), null); }
  readSave(account, charId, slot) { return this.pairJournal?.overlay(account, charId, slot) ?? this.readDiskSave(account, charId, slot); }
  writeSave(account, charId, slot, value) {
    this.pairJournal?.beforeMutation(account, charId);
    return this.writeDiskSave(account, charId, slot, value);
  }
  writeDiskSave(account, charId, slot, value, durable = false) {
    const file = this.saveFile(account, charId, slot);
    try { if (fs.existsSync(file)) fs.copyFileSync(file, file + ".bak"); } catch {}
    writeJson(file, value, durable);
  }
  deleteSave(account, charId, slot) {
    this.pairJournal?.beforeMutation(account, charId);
    try { fs.rmSync(this.saveFile(account, charId, slot)); } catch {}
  }
  slotsOf(account, charId) {
    try {
      return fs.readdirSync(this.saveDir(account, charId)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    } catch { return []; }
  }
}

export const dataDir = DATA;
