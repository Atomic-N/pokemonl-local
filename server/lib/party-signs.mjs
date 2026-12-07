import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const KINDS = new Set(["any", "quest", "raid", "hunt", "battle", "trade", "explore"]);
const LOCK_MARKER = "••••••";
const clean = (s, max) => typeof s === "string" && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
const validKey = (s, n) => typeof s === "string" && s.length === n && /^[a-f0-9]+$/.test(s);
const digest = (pin, salt) => scryptSync(pin, Buffer.from(salt, "hex"), 32);

export function validStoredAd(ad) {
  return !!ad && clean(ad.n, 24) && !!ad.n.trim() && clean(ad.g, 60) && KINDS.has(ad.k) &&
    typeof ad.pub === "boolean" && typeof ad.hide === "boolean" &&
    ((ad.hash === undefined && ad.salt === undefined) || (validKey(ad.hash, 64) && validKey(ad.salt, 32)));
}

export function prepareAd(input, existing) {
  if (!input || !clean(input.n, 24) || !input.n.trim() || !clean(input.g, 60) || !KINDS.has(input.k) ||
      (input.pw !== undefined && !clean(input.pw, 16))) return null;
  const ad = { n: input.n.trim(), g: input.g.trim(), k: input.k, pub: input.pub === 1, hide: input.hide === 1 };
  if (input.pw === LOCK_MARKER) {
    if (!existing?.hash) return null;
    ad.salt = existing.salt;
    ad.hash = existing.hash;
  } else if (input.pw) {
    ad.salt = randomBytes(16).toString("hex");
    ad.hash = digest(input.pw, ad.salt).toString("hex");
  }
  return ad;
}

export function canEnter(ad, pin) {
  if (!ad.hash) return true;
  return clean(pin, 16) && !!pin && pin !== LOCK_MARKER && timingSafeEqual(Buffer.from(ad.hash, "hex"), digest(pin, ad.salt));
}

export function publicSign(ad, size) {
  return { n: ad.n, g: ad.g, k: ad.k, size, ...(ad.hash ? { lock: 1 } : {}) };
}

export function nativeAd(ad) {
  // This marker displays “locked” in the original client. It never authorizes a join.
  return { n: ad.n, g: ad.g, k: ad.k, ...(ad.pub ? { pub: 1 } : {}), ...(ad.hide ? { hide: 1 } : {}), ...(ad.hash ? { pw: LOCK_MARKER } : {}) };
}
