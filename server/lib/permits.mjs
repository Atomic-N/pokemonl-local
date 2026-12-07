import { ActionError } from "./settlement.mjs";

// Vendor permits: one season (seven days) per town, bought at a department
// store counter and started by the first stall opened there.
export const SEASON_MS = 7 * 86400000;
const MAX_SEASONS = 8;
const BASE_PRICE = 5000;
const PER_STALL = 500;
const TAX_PER_STALL = 1; // percent per stall already standing, capped below
const MAX_TAX = 10;
const fail = (why, text) => { throw new ActionError(why, text); };

export const permitTown = (world) => String(world || "").replace(/^world:/, "").replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());

export function permitState(authority) {
  authority.permits ??= {};
  return authority.permits;
}

export function seasonOf(authority, world) {
  const row = authority?.permits?.[world];
  if (!row) return null;
  return { until: Number(row.until) || 0, waiting: Number(row.waiting) || 0, tax: Number(row.tax) || 0 };
}

export function quote(world, openStalls, state) {
  const season = state ?? { until: 0, waiting: 0, tax: 0 };
  const price = BASE_PRICE + PER_STALL * Math.max(0, openStalls);
  const tax = Math.min(MAX_TAX, TAX_PER_STALL * Math.max(0, openStalls));
  const total = (season.until > Date.now() ? 1 : 0) + season.waiting;
  return { town: permitTown(world), world, price, until: season.until, tax: season.until > Date.now() ? season.tax : tax,
    free: Math.max(0, 12 - openStalls), waiting: season.waiting, full: total >= MAX_SEASONS };
}

export function buySeason(authority, world, openStalls) {
  const state = permitState(authority);
  const season = seasonOf(authority, world) ?? { until: 0, waiting: 0, tax: 0 };
  if ((season.until > Date.now() ? 1 : 0) + season.waiting >= MAX_SEASONS) fail("full", "这个城镇同时最多持有八季许可证。");
  const tax = season.until > Date.now() ? season.tax : Math.min(MAX_TAX, TAX_PER_STALL * Math.max(0, openStalls));
  state[world] = { until: season.until, waiting: season.waiting + 1, tax };
  return state[world];
}

// The first stall of a season starts it; afterwards the season just runs.
export function requireSeason(authority, world) {
  const state = permitState(authority);
  const season = seasonOf(authority, world);
  if (season && season.until > Date.now()) return { started: false, ...season };
  if (!season || season.waiting < 1) fail("permit", "这里需要一个在有效期内的摆摊许可证。");
  state[world] = { until: Date.now() + SEASON_MS, waiting: season.waiting - 1, tax: season.tax };
  return { started: true, until: state[world].until, waiting: state[world].waiting, tax: state[world].tax };
}
