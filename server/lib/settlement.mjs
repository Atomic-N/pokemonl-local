import { randomUUID } from "node:crypto";

export class ActionError extends Error {
  constructor(why, text) { super(text); this.why = why; }
}

// Commit result and receipt together in the character's MAIN snapshot. This is
// synchronous (single server process); delivery to the socket follows the write.
export function transact(store, session, { key, fingerprint, rev, why, decide }) {
  const save = store.readSave(session.account, session.charId, "MAIN");
  const previous = save?.authority?.receipts ?? [];
  const existing = previous.find((row) => row.key === key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw new ActionError("request", "请求编号已被另一笔操作使用。");
    return existing;
  }
  // The native client only attaches "rev" to the few requests it commits for
  // first (claim, care, quest, faction...). Everything else (ground items,
  // errands, farming, cooking, secret bases) arrives with rev === undefined,
  // and a strict comparison there rejected every transaction as "moved".
  // A private server therefore trusts the version it already holds unless the
  // operator asks for strict client versions with TRUST_CLIENT=0.
  const effectiveRev = (rev !== undefined && process.env.TRUST_CLIENT === "0") ? rev : save?.rev;
  if (!save || effectiveRev !== save.rev || !Number.isSafeInteger(effectiveRev) || effectiveRev >= Number.MAX_SAFE_INTEGER) {
    throw new ActionError("moved", "存档版本已变化，请同步后重试。");
  }
  const data = structuredClone(save.data);
  const authority = structuredClone(save.authority ?? {});
  const { delta, reply } = decide(data, authority);
  const at = Date.now();
  const entry = { id: randomUUID(), why, delta, rev: effectiveRev + 1 };
  data.ledger = [...(Array.isArray(data.ledger) ? data.ledger : []).slice(-63), { ...entry, at }];
  const receipt = { key, fingerprint, entry, reply };
  store.writeSave(session.account, session.charId, "MAIN", {
    ...save, data, rev: entry.rev, at,
    authority: { ...authority, receipts: [...previous.slice(-63), receipt] },
  });
  return receipt;
}
