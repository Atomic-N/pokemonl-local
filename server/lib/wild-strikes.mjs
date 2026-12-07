import fs from "node:fs";
import { strikeMoves, typedStrikeMoves } from "../../site/__local/wild-rules.mjs";

const wiki = JSON.parse(fs.readFileSync(new URL("../../site/wiki/data.json", import.meta.url), "utf8"));
const species = new Map(wiki.species.map((row) => [row.n, row]));
const moves = new Map(wiki.moves.map((row) => [row.id, row]));
const typeIndex = new Map(wiki.types.ids.map((id, i) => [id, i]));
const multiplierFor = (offense, types) => [...new Set(types)].reduce((n, defense) =>
  n * (wiki.types.chart[typeIndex.get(offense)]?.[typeIndex.get(defense)] ?? 1), 1);
const CALL = 2;
const hpStat = (base, level) => Math.floor(2 * base * level / 100) + level + 10;
const otherStat = (base, level) => Math.floor(2 * base * level / 100) + 5;
const integer = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

export const wildMaxHp = (row) => hpStat(species.get(row.national).base[0], row.level);

const statusImmuneTypes = new Map([["BRN", [10]], ["PAR", [13]], ["PSN", [3, 8]]]);
export function rollWildStatus(moveId, national, random = Math.random) {
  const rule = moves.get(moveId)?.behaviour?.status;
  const defender = species.get(national);
  const immune = statusImmuneTypes.get(rule?.name);
  if (!defender || !immune || defender.types.some((type) => immune.includes(type)) ||
      !Number.isFinite(rule.chance) || rule.chance <= 0 || rule.chance > 1) return undefined;
  return random() < rule.chance ? rule.name : undefined;
}

export function evaluateWildStrike(command, uid, save, lease, playerDistance, typed = false) {
  if (!Array.isArray(command) || command.length !== 8 || !integer(command[1], 0, 0x7fffffff) || command[2] !== CALL ||
      !integer(command[3], 0, 5) || !integer(command[4], 0, 3) || !integer(command[5], 1, 32) ||
      !integer(command[6], 0, 3276800) || !integer(command[7], 0, 3276800)) return { error: "Unsupported fight command" };
  const [, , , slot, moveSlot, target, aimX, aimZ] = command;
  const foe = lease?.record;
  if (!foe || target !== foe.id) return { error: "Claim this wild Pokémon first" };
  if (Math.hypot(aimX / 100 - foe.x, aimZ / 100 - foe.z) > 0.75) return { error: "Target moved" };
  const party = save?.data?.party;
  const mon = Array.isArray(party) && party[slot];
  if (!mon || typeof uid !== "string" || !uid || uid.length > 80 || mon.uid !== uid || (mon.hp !== undefined && (!Number.isFinite(mon.hp) || mon.hp <= 0)) ||
      mon.egg !== undefined || !integer(mon.level, 1, 100) || !Array.isArray(mon.moves)) return { error: "Save a ready party member first" };
  const attacker = species.get(mon.national), defender = species.get(foe.national);
  const id = mon.moves[moveSlot], move = moves.get(id);
  if (!attacker || !defender || !(typed ? typedStrikeMoves : strikeMoves).has(id) || !move ||
      (typed ? ![0, 1].includes(move.cls) : move.cls !== 0 || move.type !== 0) || move.power <= 0) {
    return { error: "Move is outside strike preview" };
  }
  // The preview has no authoritative party actor position. It uses the
  // trainer's accepted location and a bounded approximation of melee range.
  const reach = Math.min(8, 1 + (move.shape?.range ?? 1) + (move.behaviour?.params?.distance ?? 0));
  if (playerDistance > reach) return { error: "Too far" };
  const special = typed && move.cls === 1;
  const attack = otherStat(attacker.base[special ? 4 : 1], mon.level);
  const defense = otherStat(defender.base[special ? 5 : 2], foe.level);
  const stab = attacker.types.includes(move.type) ? 1.5 : 1;
  const multiplier = typed ? multiplierFor(move.type, defender.types) : 1;
  const damage = multiplier === 0 ? 0 : Math.max(1, Math.floor((Math.floor((2 * mon.level / 5 + 2) * move.power * attack / defense / 50) + 2) * stab * multiplier));
  const s = move.shape ?? {};
  const ticks = (s.windup ?? 0) + (s.active ?? 0) + (s.recovery ?? 0) + (s.cooldown ?? 60);
  return { damage, multiplier, move: id, cooldown: Math.max(500, Math.ceil(ticks * 1000 / 60)) };
}
