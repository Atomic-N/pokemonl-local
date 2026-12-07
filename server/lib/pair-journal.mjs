import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 64 * 1024 * 1024;
const id = (v, n) => typeof v === "string" && v.length === n && /^[a-f0-9]+$/.test(v);
const owned = (store, row) => Object.values(store.accounts.users).find((account) => account.id === row.account && store.characterOf(account, row.char));
const has = (snapshot, receipt) => snapshot?.authority?.receipts?.some((r) => r.entry?.id === receipt) === true;

export class PairJournal {
  constructor(store) {
    this.store = store;
    this.path = path.join(store.dir, "trade-pending.json");
    this.rows = null;
    try {
      if (fs.statSync(this.path).size > MAX_BYTES) throw Error("pair journal exceeds limit");
      const record = JSON.parse(fs.readFileSync(this.path, "utf8"));
      if (record.version !== 1 || !this.valid(record.rows)) throw Error("invalid trade journal; refusing to start with uncertain saves");
      this.rows = record.rows;
      this.recover();
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  valid(rows) {
    return Array.isArray(rows) && rows.length === 2 && rows[0]?.account !== rows[1]?.account && rows.every((r) =>
      id(r?.account, 16) && id(r.char, 12) && Number.isSafeInteger(r.base) && r.base >= 0 &&
      r.next?.rev === r.base + 1 && typeof r.receipt === "string" && has(r.next, r.receipt) && owned(this.store, r));
  }

  overlay(account, char, slot) {
    if (String(slot).toUpperCase() !== "MAIN") return undefined;
    const row = this.rows?.find((p) => p.account === account.id && p.char === char);
    return row ? structuredClone(row.next) : undefined;
  }

  // Called before later mutations of affected roles. It is OK to keep both
  // after-images served from the journal while the filesystem is failing.
  beforeMutation(account, char) {
    if (!this.rows?.some((row) => row.account === account.id && row.char === char)) return;
    if (!this.recover()) throw Object.assign(Error("atomic trade pending recovery; affected saves are read-only"), { code: "PAIR_RECOVERY" });
  }

  recover() {
    if (!this.rows) return true;
    try {
      for (const row of this.rows) {
        const account = owned(this.store, row);
        if (!account) throw Error("journal ownership disappeared");
        const current = this.store.readDiskSave(account, row.char, "MAIN");
        if (current?.rev === row.next.rev && has(current, row.receipt)) continue;
        if (current?.rev !== row.base) throw Error("trade journal encountered a divergent save revision");
        this.store.writeDiskSave(account, row.char, "MAIN", row.next, true);
      }
      fs.unlinkSync(this.path);
      this.rows = null;
      return true;
    } catch { return false; }
  }

  publish(rows) {
    if (this.rows && !this.recover()) throw Error("another atomic trade is pending recovery");
    if (!this.valid(rows) || rows.some((r) => this.store.readDiskSave(owned(this.store, r), r.char, "MAIN")?.rev !== r.base)) {
      throw Error("pair save revision changed before publishing");
    }
    const text = JSON.stringify({ version: 1, rows });
    if (Buffer.byteLength(text) > MAX_BYTES) throw Error("trade journal exceeds limit");
    const temporary = this.path + ".tmp";
    const fd = fs.openSync(temporary, "w");
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // Publishing the whole journal is the commit point. No asynchronous gap
    // between this point and serving both snapshots through the overlay.
    fs.renameSync(temporary, this.path);
    this.rows = rows;
    return this.recover();
  }
}
