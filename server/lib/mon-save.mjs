import { randomBytes } from "node:crypto";

// The mirror's save validator only accepts 8–16 lowercase alphanumeric chars.
export const mintMonUid = () => randomBytes(8).toString("hex");

export function savedGender(femaleEighths, roll) {
  return Number.isInteger(femaleEighths) && femaleEighths >= 0 && femaleEighths <= 8
    ? { gender: roll * 8 < femaleEighths ? 2 : 1 } : {};
}

export function registerCaught(progress, national) {
  if (!Array.isArray(progress.caught)) progress.caught = [];
  if (!progress.caught.includes(national)) progress.caught.push(national);
  // Native Pokédex uses { species: [area labels] } for seen and an ID list for caught.
  // Preserve global registrations from earlier interim snapshots when touched.
  if (Array.isArray(progress.seen)) {
    progress.seen = Object.fromEntries(progress.seen.filter(Number.isSafeInteger).map((id) => [id, []]));
  }
  if (!progress.seen || typeof progress.seen !== "object") progress.seen = {};
  if (!Object.hasOwn(progress.seen, national)) progress.seen[national] = [];
}
