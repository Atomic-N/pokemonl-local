import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActionError, transact } from "./settlement.mjs";

const dictionary = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const items = new Map(dictionary.items.map((row) => [row.id, row]));
const MAX_FILE = 4 * 1024 * 1024;
const MAX_OUTBOX = 256 * 1024;
const MAX_ROWS = 4000;
const MAX_PENDING = 40;
const CLAIM_BATCH = 20;
const MAX_MONEY = 1e9;
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const count = (n) => Number.isSafeInteger(n) && n > 0;
const id = (v) => typeof v === "string" && /^[a-f0-9]{16}$/.test(v);
const charId = (v) => typeof v === "string" && /^[a-f0-9]{12}$/.test(v);
const key = (v) => typeof v === "string" && v.length >= 1 && v.length <= 80;
const line = (v, max) => typeof v === "string" && v.trim().length >= 1 && v.length <= max;
const capOf = (item) => item.pocket === "key" ? 1 : item.id === "coins" ? 999999 : 9999;

// One attachment set, validated the same way the shops count a stack.
function attachments(raw) {
  if (raw === undefined) return {};
  if (!object(raw)) throw Error("items must be an object");
  const out = {};
  for (const [item, n] of Object.entries(raw)) {
    if (!items.has(item) || !count(n) || n > 9999) throw Error("unknown item or count: " + item);
    out[item] = n;
  }
  return out;
}

/*
 * Server-authored delivery. The operator writes DATA_DIR/mail-outbox.json;
 * each row carries its own key, so re-editing the file never pays twice.
 * Claiming goes through transact(), so the bag, the purse and the receipt
 * for one batch commit together, and a retry returns the same receipt.
 */
export class MailService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "mail.json");
    this.outbox = path.join(store.dir, "mail-outbox.json");
    this.rows = [];
    this.keys = new Set();
    this.pending = null;
    this.locked = false;
    this.outboxStamp = -1;
    this.load();
    this.recover();
    // The operator file is applied at boot and again whenever it changes.
    try { this.ingest(); } catch (error) { manager_log(this.manager, "outbox not applied: " + (error.message || error)); }
  }

  load() {
    try {
      const stat = fs.statSync(this.file);
      if (!stat.isFile() || stat.size > MAX_FILE) throw Error("mail file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.rows) || !Array.isArray(data.keys)) throw Error("mail file format");
      const keys = new Set();
      for (const row of data.rows) {
        if (!id(row?.to) || !charId(row.char) || !key(row.key) || keys.has(row.key.trim() + ":" + row.to) ||
            !line(row.from, 40) || !line(row.subject, 120) || (row.body !== undefined && typeof row.body !== "string") ||
            !Number.isSafeInteger(row.money ?? 0) || (row.items !== undefined && !object(row.items)) ||
            !Number.isSafeInteger(row.at)) throw Error("invalid mail row");
        if (row.items) for (const [item, n] of Object.entries(row.items)) {
          if (!items.has(item) || !count(n)) throw Error("invalid mail attachment");
        }
        keys.add(row.key.trim() + ":" + row.to);
        this.rows.push({ ...row, items: row.items ?? {}, money: row.money ?? 0, claimedAt: row.claimedAt ?? null });
      }
      if (data.pending !== undefined && data.pending !== null) {
        const p = data.pending;
        if (!key(p?.key) || !id(p.to) || !charId(p.char) || !Array.isArray(p.ids)) throw Error("invalid mail journal");
        this.pending = { key: p.key, to: p.to, char: p.char, ids: p.ids.filter((v) => typeof v === "string") };
      }
      for (const v of data.keys) if (key(v)) this.keys.add(v);
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.locked = true;
        this.rows = [];
        this.keys.clear();
        this.pending = null;
        manager_log(this.manager, "mail disabled, original file kept: " + error.message);
      }
    }
    this.keys = new Set([...this.keys, ...this.rows.map((row) => row.key.trim() + ":" + row.to)]);
  }

  write(rows = this.rows, pending = this.pending) {
    const text = JSON.stringify({ version: 1, rows, keys: [...this.keys], ...(pending ? { pending } : {}) });
    if (Buffer.byteLength(text) > MAX_FILE) throw new ActionError("full", "邮件存档已满。");
    fs.writeFileSync(this.file + ".tmp", text, { flush: true });
    fs.renameSync(this.file + ".tmp", this.file);
    this.rows = rows;
    this.pending = pending;
  }

  ensure() { if (this.locked) throw new ActionError("storage", "邮件存档暂不可用，原文件已保留。"); }

  /* Internal senders (stalls, quests) use the same rows as the outbox. */
  deliver({ account, char, from = "the staff", subject, body, items = {}, money = 0, key }) {
    this.ensure();
    const target = typeof char === "string" ? char : char?.id;
    if (!account || !charId(target) || typeof key !== "string" || !key.trim()) {
      throw new ActionError("storage", "邮件缺少归属或编号。");
    }
    if (this.keys.has(key.trim() + ":" + account.id)) return false;
    const give = attachments(items);
    if (!Object.keys(give).length && !money) return false;
    const rows = [...this.rows];
    const tag = key.trim() + ":" + account.id;
    rows.push({ id: randomUUID(), key: key.trim(), to: account.id, char: target, from, subject: String(subject ?? "").slice(0, 120),
      body, items: give, money, at: Date.now(), claimedAt: null });
    this.write(rows);
    this.keys.add(tag);
    return true;
  }

  /* ---- operator outbox ---- */
  ingest(force = false) {
    this.ensure();
    let stat;
    try { stat = fs.statSync(this.outbox); } catch { return 0; }
    if (!stat.isFile() || stat.size > MAX_OUTBOX) {
      manager_log(this.manager, "mail-outbox.json ignored: must be a file of at most 256 KiB");
      return 0;
    }
    const stamp = stat.mtimeMs;
    if (!force && stamp === this.outboxStamp) return 0;
    this.outboxStamp = stamp;
    let list;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.outbox, "utf8").replace(/^\uFEFF/, ""));
      list = Array.isArray(parsed) ? parsed : parsed?.rows;
    } catch (error) {
      manager_log(this.manager, "mail-outbox.json ignored: " + error.message);
      return 0;
    }
    if (!Array.isArray(list)) return 0;
    const rows = [...this.rows], seen = new Set(this.keys);
    let added = 0;
    for (const raw of list) {
      if (!object(raw) || !key(raw.key) || typeof raw.user !== "string" || !line(raw.user, 16) ||
          !line(raw.from ?? "the staff", 40) || !line(raw.subject, 120) ||
          (raw.body !== undefined && typeof raw.body !== "string") || (raw.body ?? "").length > 2000 ||
          !Number.isSafeInteger(raw.money ?? 0) || (raw.money ?? 0) < 0 || (raw.money ?? 0) > MAX_MONEY) {
        manager_log(this.manager, "mail-outbox.json row skipped: invalid shape");
        continue;
      }
      let give;
      try { give = attachments(raw.items); } catch (error) {
        manager_log(this.manager, "mail-outbox.json row skipped: " + error.message);
        continue;
      }
      const account = this.store.findByName(raw.user);
      if (!account) { manager_log(this.manager, "mail-outbox.json row skipped: no account " + raw.user); continue; }
      let target = null;
      if (raw.char !== undefined) {
        target = account.characters.find((c) => c.id === raw.char || c.name === String(raw.char)) ?? null;
      } else if (account.characters.length === 1) target = account.characters[0];
      if (!target) { manager_log(this.manager, "mail-outbox.json row skipped: no single matching character for " + raw.user); continue; }
      const tag = raw.key.trim() + ":" + account.id;
      if (seen.has(tag)) continue;
      if (!Object.keys(give).length && !raw.money) {
        manager_log(this.manager, "mail-outbox.json row skipped: nothing to deliver");
        continue;
      }
      if (rows.filter((r) => !r.claimedAt && r.to === account.id && r.char === target.id).length >= MAX_PENDING) {
        manager_log(this.manager, "mail-outbox.json row skipped: mailbox full for " + raw.user);
        continue;
      }
      if (rows.length >= MAX_ROWS) { manager_log(this.manager, "mail-outbox.json row skipped: store full"); break; }
      seen.add(tag);
      rows.push({ id: randomUUID(), key: raw.key.trim(), to: account.id, char: target.id, from: raw.from ?? "the staff",
        subject: raw.subject.trim(), ...(raw.body ? { body: raw.body } : {}), items: give, money: raw.money ?? 0,
        at: Date.now(), claimedAt: null });
      added++;
    }
    if (added) {
      try { this.write(rows); this.keys = seen; }
      catch (error) {
        this.outboxStamp = -1;
        manager_log(this.manager, "mail-outbox.json could not be stored: " + (error.code || error.message));
        return 0;
      }
    }
    return added;
  }

  pendingRows(account, character) {
    return this.rows.filter((row) => row.to === account.id && row.char === character && !row.claimedAt);
  }

  count(account, character) {
    if (this.locked) return 0;
    try { this.ingest(); } catch {}
    return this.pendingRows(account, character).length;
  }

  /* A journal row is only cleared once the matching receipt is on disk. */
  recover() {
    const pending = this.pending;
    if (!pending) return;
    const account = Object.values(this.store.accounts.users).find((row) => row.id === pending.to);
    const save = account && this.store.readSave(account, pending.char, "MAIN");
    const done = (save?.authority?.receipts ?? []).some((row) => row.key === pending.key);
    if (!done) { this.pending = null; this.write(this.rows, null); return; }
    this.finish(pending.ids);
  }

  finish(ids) {
    const wanted = new Set(ids), at = Date.now();
    const rows = this.rows.map((row) => wanted.has(row.id) ? { ...row, claimedAt: row.claimedAt ?? at } : row);
    this.write(rows, null);
  }

  claim(session, rev) {
    this.ensure();
    this.ingest();
    if (this.pending) this.recover();
    const rows = this.pendingRows(session.account, session.charId).slice(0, CLAIM_BATCH);
    if (!rows.length) return { ok: true, msgs: [] };
    const tag = "claim:" + rows.map((row) => row.id).join(",");
    const journal = { key: tag, to: session.account.id, char: session.charId, ids: rows.map((row) => row.id) };
    // Prepared before the save is touched: a crash can only leave the rows
    // claimed-but-unsent if the receipt is already durable, and recover()
    // then finishes them without paying a second time.
    this.write(this.rows, journal);
    let receipt;
    try {
      receipt = transact(this.store, session, {
        key: tag, fingerprint: tag, rev, why: "a delivery",
        decide(data) {
          if (!object(data?.bag) || !object(data?.progress) || !Number.isSafeInteger(data.progress.money)) {
            throw new ActionError("moved", "请先同步角色存档。");
          }
          const changes = new Map();
          let money = 0;
          for (const row of rows) {
            for (const [item, n] of Object.entries(row.items)) {
              const cap = capOf(items.get(item));
              const have = Object.hasOwn(data.bag, item) ? data.bag[item] : 0;
              if (!Number.isSafeInteger(have) || have < 0) throw new ActionError("moved", "背包存档格式错误。");
              // A key item is unique: a second copy cannot exist, so it is dropped.
              if (cap === 1 && have >= 1) continue;
              if (have + n > cap) throw new ActionError("busy", "背包已满，请腾出空间后再领取邮件。");
              changes.set(item, (changes.get(item) ?? 0) + n);
            }
            money += row.money;
          }
          const balance = data.progress.money + money;
          if (!Number.isSafeInteger(balance) || balance < 0) throw new ActionError("busy", "金币数量超出限制。");
          for (const [item, n] of changes) data.bag[item] = (data.bag[item] ?? 0) + n;
          data.progress.money = balance;
          return { delta: { money, items: Object.fromEntries(changes) }, reply: null };
        },
      });
    } catch (error) {
      this.pending = null;
      try { this.write(this.rows, null); } catch {}
      throw error;
    }
    this.finish(rows.map((row) => row.id));
    const entry = receipt.entry;
    return { ok: true, msgs: [{ t: "settled", id: entry.id, why: entry.why, delta: entry.delta, rev: entry.rev, mail: true }] };
  }

  claimWs(session, msg) {
    const refuse = (why, text) => session.send({ t: "refused", of: "claim", why, text });
    try {
      if (!Number.isSafeInteger(msg?.rev) || msg.rev < 1) return refuse("nosave", "请先保存角色再领取邮件。");
      const result = this.claim(session, msg.rev);
      for (const packet of result.msgs) session.send(packet);
    } catch (error) {
      if (!(error instanceof ActionError)) this.manager.log("mail claim failed: " + (error.code || error.message));
      refuse(error instanceof ActionError && ["moved", "busy"].includes(error.why) ? error.why : "error",
        error instanceof ActionError ? error.message : "邮件领取尚未写入，请稍后重试。");
    }
  }
}

function manager_log(manager, text) { try { manager.log("mail: " + text); } catch {} }
