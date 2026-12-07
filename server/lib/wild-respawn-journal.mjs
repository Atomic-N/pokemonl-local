import fs from "node:fs";
import path from "node:path";

const schema = 1;
const maxBytes = 65536;
const hex = (v, n) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
const pendingValid = (p) => !p || (hex(p.accountId, 16) && hex(p.charId, 12) &&
  typeof p.key === "string" && /^(wildball|wildko):/.test(p.key) && p.key.length <= 120 &&
  typeof p.fingerprint === "string" && p.fingerprint.length <= 400);

export class WildRespawnJournal {
  constructor(dir, store) {
    this.file = path.join(dir, "wild-respawn.json");
    this.rows = new Map();
    let raw;
    try {
      if (fs.statSync(this.file).size > maxBytes) throw Error("wild respawn journal exceeds limit");
      raw = fs.readFileSync(this.file, "utf8");
    } catch (error) { if (error.code === "ENOENT") return; throw error; }
    const state = JSON.parse(raw);
    if (state?.version !== schema || !Array.isArray(state.rows) || state.rows.length > 32) throw Error("invalid wild respawn journal");
    const accounts = new Map(Object.values(store.accounts.users).map((account) => [account.id, account]));
    const seen = new Set(), now = Date.now();
    for (const row of state.rows) {
      if (!Number.isSafeInteger(row?.id) || row.id < 1 || row.id > 32 || seen.has(row.id) ||
          typeof row.key !== "string" || !row.key.length || row.key.length > 240 ||
          !Number.isSafeInteger(row.until) || row.until < 1 || !pendingValid(row.pending)) throw Error("invalid wild respawn row");
      seen.add(row.id);
      if (row.until <= now) continue;
      if (row.pending) {
        const { accountId, charId, key, fingerprint } = row.pending;
        const account = accounts.get(accountId);
        const receipt = account && store.characterOf(account, charId) && store.readSave(account, charId, "MAIN")?.authority?.receipts
          ?.find((item) => item.key === key && item.fingerprint === fingerprint && item.reply?.target === row.id &&
            (key.startsWith("wildball:") ? item.reply.caught === true && item.entry?.why === "a catch" :
              item.reply.defeated === true && item.entry?.why === "a wild knockout"));
        if (!receipt) continue;
      }
      this.rows.set(row.id, { id: row.id, key: row.key, until: row.until });
    }
    // Persist normalized state at boot so unresolved prepares cannot linger.
    this.replace(this.rows);
  }

  replace(rows) {
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ version: schema, rows: [...rows.values()] }), { flush: true });
    fs.renameSync(tmp, this.file);
    this.rows = rows;
  }

  prepare(id, key, until, pending) {
    const now = Date.now(), rows = new Map([...this.rows].filter(([, row]) => row.until > now));
    rows.set(id, { id, key, until, ...(pending ? { pending } : {}) });
    this.replace(rows);
    return until;
  }

  commit(id, until) {
    const row = this.rows.get(id);
    if (!row?.pending || row.until !== until) return;
    const rows = new Map(this.rows);
    rows.set(id, { id, key: row.key, until });
    this.replace(rows);
  }

  restoreUntil(id, key) {
    const row = this.rows.get(id);
    return row?.key === key && row.until > Date.now() ? row.until : undefined;
  }
}
