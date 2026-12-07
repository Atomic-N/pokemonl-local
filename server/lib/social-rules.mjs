import fs from "node:fs";
import path from "node:path";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { J as levels, Z as normalize } from "../../site/assets/src-DwQVvo-u.js";
import { ActionError } from "./settlement.mjs";

const defaults = Object.freeze(normalize({}));
const PIN = /^\d{4,8}$/;
const MAX = 4 * 1024 * 1024;
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (why, text) => { throw new ActionError(why, text); };
const hash = (pin, salt) => scryptSync(pin, Buffer.from(salt, "hex"), 32);
function valid(rules) {
  return object(rules) && Object.entries(rules).every(([k, v]) => Object.hasOwn(defaults, k) &&
    (typeof defaults[k] === "boolean" ? typeof v === "boolean" : levels.includes(v)));
}

export class SocialRules {
  constructor(manager, store) {
    this.manager = manager; this.store = store;
    this.file = path.join(store.dir, "social-rules.json");
    this.rows = new Map(); this.attempts = new Map();
    this.available = true;
    try {
      if (fs.statSync(this.file).size > MAX) throw Error("social rules size");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.rows)) throw Error("social rules format");
      for (const row of data.rows) {
        if (!/^[a-f0-9]{16}$/.test(row?.id ?? "") || this.rows.has(row.id) || !valid(row.rules) ||
            (row.lock && (!/^[a-f0-9]{32}$/.test(row.lock.salt) || !/^[a-f0-9]{64}$/.test(row.lock.digest)))) throw Error("invalid social rules row");
        this.rows.set(row.id, { id: row.id, rules: normalize(row.rules), lock: row.lock ?? null });
      }
    } catch (error) {
      if (error.code !== "ENOENT") { this.available = false; this.rows.clear(); manager.log("social rules disabled: source file requires repair"); }
    }
  }

  row(account) { return this.rows.get(account.id) ?? { id: account.id, rules: defaults, lock: null }; }
  view(account) {
    if (!this.available) fail("storage", "隐私设置暂不可用。");
    const row = this.row(account);
    return { ok: true, rules: row.rules, locked: !!row.lock };
  }

  update(account, request) {
    if (!this.available) fail("storage", "隐私设置暂不可用。");
    if (!object(request) || Object.keys(request).some((k) => !["rules", "pin", "newPin"].includes(k)) ||
        (request.rules !== undefined && !valid(request.rules)) ||
        (request.newPin !== undefined && (typeof request.newPin !== "string" || (request.newPin && !PIN.test(request.newPin))))) fail("shape", "隐私设置或 PIN 格式无效。");
    const old = this.row(account), now = Date.now();
    if (old.lock) {
      let attempts = this.attempts.get(account.id);
      if (!attempts || now >= attempts.until) attempts = { count: 0, until: now + 60000 };
      if (attempts.count >= 5) fail("rate", "PIN 尝试过多，请稍后重试。");
      if (typeof request.pin !== "string" || !PIN.test(request.pin) ||
          !timingSafeEqual(hash(request.pin, old.lock.salt), Buffer.from(old.lock.digest, "hex"))) {
        attempts.count++; this.attempts.set(account.id, attempts);
        fail("pin", "请提供正确的当前 PIN。");
      }
      this.attempts.delete(account.id);
    }
    if (request.rules === undefined && request.newPin === undefined) return this.view(account);
    const row = { ...old, rules: normalize({ ...old.rules, ...request.rules }) };
    if (request.newPin !== undefined) {
      const salt = randomBytes(16).toString("hex");
      row.lock = request.newPin ? { salt, digest: hash(request.newPin, salt).toString("hex") } : null;
    }
    const next = new Map(this.rows); next.set(row.id, row);
    const bytes = JSON.stringify({ version: 1, rows: [...next.values()] });
    if (Buffer.byteLength(bytes) > MAX) fail("storage", "隐私存档容量已满。");
    fs.writeFileSync(this.file + ".tmp", bytes, { flush: true });
    fs.renameSync(this.file + ".tmp", this.file); this.rows = next;
    return this.view(account);
  }

  talks(account) { return this.available && this.row(account).rules.talk; }
  allows(from, to, action) {
    if (!this.available || !from || !to) return false;
    const a = from.account ?? from, b = to.account ?? to;
    if (a.id === b.id) return true;
    const level = this.row(b).rules[action];
    if (level === "all") return true;
    if (level === "friends") return this.manager.friends.areFriends(a, b);
    if (level !== "party") return false;
    const membership = this.manager.parties.byMember;
    const groups = (who, account) => (who.character ? [who.character] : account.characters)
      .map((char) => membership.get(account.id + ":" + char.id)).filter(Boolean);
    const theirs = groups(to, b);
    return groups(from, a).some((group) => theirs.includes(group));
  }
}
