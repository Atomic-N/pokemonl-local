import { ActionError, transact } from "./settlement.mjs";

// Defined explicitly by the experiment operator, not presented as native loot.
const permitted = new Set(["pokeBall", "potion", "antidote", "paralyzeHeal", "oranBerry", "sitrusBerry"]);
const validObject = (data) => data && typeof data === "object" && !Array.isArray(data);

export function defeatRewardOf(data) {
  if (!validObject(data) || Object.keys(data).some((key) => key !== "item" && key !== "n") ||
      !permitted.has(data.item) || !Number.isSafeInteger(data.n) || data.n < 1 || data.n > 3) {
    throw new Error("invalid wild-lab defeatReward");
  }
  return Object.freeze({ item: data.item, n: data.n });
}

export function settleWildDefeat(session, save, record, lease, reward, prepareRespawn) {
  const key = "wildko:" + lease.id;
  const fingerprint = JSON.stringify([session.region, session.channel, record.id, reward.item, reward.n]);
  let until;
  const receipt = transact(session.ctx.store, session, {
    key, fingerprint, rev: save.rev, why: "a wild knockout",
    decide(data) {
      if (!validObject(data?.bag)) throw new ActionError("wild-reward", "Save your bag before this rewarded strike");
      const have = Object.hasOwn(data.bag, reward.item) ? data.bag[reward.item] : 0;
      if (!Number.isSafeInteger(have) || have < 0 || have + reward.n > 9999) {
        throw new ActionError("wild-reward", "No room for the wild defeat reward");
      }
      data.bag[reward.item] = have + reward.n;
      until = prepareRespawn({ key, fingerprint });
      return { delta: { items: { [reward.item]: reward.n } }, reply: { target: record.id, defeated: true, ...reward } };
    },
  });
  return { receipt, until };
}
