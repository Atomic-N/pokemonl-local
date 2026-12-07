import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActionError } from "./settlement.mjs";
import { Un as validEmblem } from "../../site/assets/src-DwQVvo-u.js";

const MAX_MEMBERS = 24;
const MAX_INVITES = 24;
const MAX_FILE = 4 * 1024 * 1024;
const WEEK = 7 * 86400000;
const keyOf = (account, char) => account.id + ":" + char.id;
const charKey = (x) => typeof x === "string" && /^[a-f0-9]{16}:[a-f0-9]{12}$/.test(x);
const guildId = (x) => typeof x === "string" && /^[a-f0-9-]{36}$/.test(x);
const nameOf = (name) => name.normalize("NFC").trim();
const folded = (name) => nameOf(name).toLowerCase();
const nameOK = (x) => typeof x === "string" && x.length >= 3 && x.length <= 16 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]+$/u.test(x);
const fail = (why, text) => { throw new ActionError(why, text); };

export class GuildService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "guilds.json");
    this.groups = new Map();
    this.locked = false;
    try {
      if (fs.statSync(this.file).size > MAX_FILE) throw Error("guild file larger than limit");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.groups)) throw Error("bad guild file");
      const labels = new Set(), seen = new Set();
      for (const row of data.groups) {
        if (!guildId(row?.id) || this.groups.has(row.id) || !nameOK(row.name) || labels.has(folded(row.name)) ||
            !Array.isArray(row.members) || !row.members.length || row.members.length > MAX_MEMBERS ||
            !row.members.includes(row.leader) || row.members.some((k) => !charKey(k) || seen.has(k)) ||
            (row.emblem !== undefined && !validEmblem(row.emblem)) ||
            new Set(row.members.map((k) => k.split(":")[0])).size !== row.members.length ||
            !Array.isArray(row.invites) || row.invites.length > MAX_INVITES ||
            row.invites.some((i) => !charKey(i?.to) || !charKey(i.by) || !Number.isSafeInteger(i.until) || i.until <= 0)) throw Error("bad guild record");
        labels.add(folded(row.name));
        for (const k of row.members) seen.add(k);
        const members = row.members.filter((k) => this.lookup(k));
        if (!members.length) continue;
        this.groups.set(row.id, { id: row.id, name: row.name, members, leader: members.includes(row.leader) ? row.leader : members[0],
          invites: row.invites.filter((i) => i.until > Date.now() && this.lookup(i.to)), ...(row.emblem ? { emblem: row.emblem } : {}) });
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.locked = true;
        this.groups.clear();
        manager.log("guilds: original storage kept; disabled: " + error.message);
      }
    }
  }

  ensure() { if (this.locked) fail("storage", "公会存档暂不可用，原文件已保留。"); }

  lookup(key) {
    const a = this.manager.parties.lookup(key);
    return a && { user: a.account.user, char: a.character.id, name: a.character.name };
  }

  groupOf(key) { return [...this.groups.values()].find((g) => g.members.includes(key)); }
  byName(name) { return [...this.groups.values()].find((g) => folded(g.name) === folded(name)); }

  badge(session) {
    if (!this.manager.parties.current(session) || session.hidePresence || session.event || session.wildLab || session.watch || session.seam) return null;
    const group = this.groupOf(keyOf(session.account, session.character));
    return group?.emblem ? { n: group.name, e: group.emblem } : null;
  }

  syncBadge(session) {
    if (!this.manager.parties.current(session)) return;
    const channel = this.manager.channels.get(this.manager.key(session.region, session.channel));
    if (!channel) return;
    this.manager.broadcast(channel, { t: "roster", upd: [{ id: session.you, gd: this.badge(session) }] });
  }

  setEmblem(session, art) {
    const ack = (why) => session.send({ t: "gemblem", ...(why ? { why } : {}) });
    try {
      this.ensure();
      if (!this.manager.parties.current(session) || !session.shown || session.hidePresence || session.event || session.wildLab || session.watch || session.seam) {
        fail("session", "请先用当前角色进入普通多人频道。");
      }
      const owner = keyOf(session.account, session.character), group = this.groupOf(owner);
      if (!group || group.leader !== owner) fail("leader", "只有当前会长可以修改徽记。");
      if (art !== null && !validEmblem(art)) fail("emblem", "徽记须为原生 16×16 像素画，清除请用空值。");
      if (art === (group.emblem ?? null)) return ack();
      const groups = new Map(this.groups), updated = { ...group };
      if (art === null) delete updated.emblem; else updated.emblem = art;
      groups.set(group.id, updated);
      this.save(groups);
      ack();
      for (const key of group.members) this.syncBadge(this.manager.parties.live.get(key));
    } catch (error) {
      if (!(error instanceof ActionError)) this.manager.log("guild emblem write failed: " + (error.code || "unknown"));
      ack(error instanceof ActionError ? error.message : "徽记未写入，请稍后重试。");
    }
  }

  save(groups) {
    const text = JSON.stringify({ version: 1, groups: [...groups.values()] });
    if (Buffer.byteLength(text) > MAX_FILE) fail("full", "公会存档已满。");
    fs.writeFileSync(this.file + ".tmp", text);
    fs.renameSync(this.file + ".tmp", this.file);
    this.groups = groups;
  }

  view(account, char) {
    this.ensure();
    const key = keyOf(account, char), group = this.groupOf(key), now = Date.now();
    if (group) return { ok: true, guild: { name: group.name, leads: group.leader === key, ...(group.emblem ? { emblem: group.emblem } : {}) }, invites: [],
      members: group.members.flatMap((k) => { const who = this.lookup(k); return who ? [{ ...who, leader: k === group.leader }] : []; }) };
    const invites = [...this.groups.values()].flatMap((g) => g.invites.filter((i) => i.to === key && i.until > now &&
      this.manager.socialRules.allows(this.manager.parties.lookup(i.by), { account, character: char }, "guildInvite"))
      .map((i) => ({ name: g.name, ...(g.emblem ? { emblem: g.emblem } : {}), by: this.lookup(i.by)?.name ?? this.lookup(g.leader)?.name ?? "会长" })));
    return { ok: true, guild: null, members: [], invites };
  }

  resolve(text, from = null) {
    if (!text || text.length > 25) return null;
    const q = folded(text.replace(/^@/, ""));
    const candidates = from ?? Object.values(this.store.accounts.users).flatMap((a) => a.characters.map((c) => keyOf(a, c)));
    const explicitAccount = text.startsWith("@");
    const exactName = explicitAccount ? [] : candidates.filter((key) => folded(this.lookup(key)?.name ?? "") === q);
    const matches = exactName.length ? exactName : candidates.filter((key) => folded(this.lookup(key)?.user ?? "") === q);
    return matches.length === 1 ? matches[0] : null;
  }

  remove(groups, key) {
    for (const old of groups.values()) {
      const members = old.members.filter((k) => k !== key);
      if (!members.length) groups.delete(old.id);
      else {
        const invites = old.invites.filter((row) => row.to !== key);
        if (members.length !== old.members.length || invites.length !== old.invites.length) {
          groups.set(old.id, { ...old, members, invites, leader: old.leader === key ? members[0] : old.leader });
        }
      }
    }
  }

  forgetCharacter(account, char) {
    const key = keyOf(account, char);
    if (this.locked || ![...this.groups.values()].some((row) => row.members.includes(key) || row.invites.some((i) => i.to === key))) return;
    const groups = new Map(this.groups);
    this.remove(groups, key);
    this.save(groups);
  }

  command(session, text, note = (line) => session.send({ t: "sys", text: line })) {
    try {
      this.ensure();
      const payload = text.replace(/^\/(?:guild|gu)(?:\s|$)/i, "").trim();
      const op = payload.split(/\s+/, 1)[0].toLowerCase();
      const rest = payload.slice(op.length).trim(), actor = keyOf(session.account, session.character);
      const group = this.groupOf(actor), groups = new Map(this.groups);
      if (op === "create") {
        if (group) fail("member", "请先退出当前公会。");
        const name = nameOf(rest);
        if (!nameOK(name) || this.byName(name)) fail("name", "名称应为 3～16 字且未被使用。");
        const id = randomUUID();
        this.remove(groups, actor); // consumes other incoming invites when forming a guild
        groups.set(id, { id, name, members: [actor], leader: actor, invites: [] });
        this.save(groups); note("已创建公会：" + name); return;
      }
      if (op === "join") {
        if (group) fail("member", "请先退出当前公会。");
        const target = this.byName(rest);
        const allowed = target?.invites.some((i) => i.to === actor && i.until > Date.now() &&
          this.manager.socialRules.allows(this.manager.parties.lookup(i.by), session, "guildInvite"));
        if (!allowed || target.members.length >= MAX_MEMBERS || target.members.some((k) => k.startsWith(session.account.id + ":"))) {
          fail("invite", "没有该角色可使用的公会邀请，或公会已满。");
        }
        this.remove(groups, actor);
        const current = groups.get(target.id);
        groups.set(target.id, { ...current, members: [...current.members, actor] });
        this.save(groups); this.syncBadge(session); note("已加入公会：" + target.name); return;
      }
      if (op === "leave") {
        if (!group || rest !== "confirm") fail("confirm", "请从公会页确认退出。");
        this.remove(groups, actor);
        this.save(groups); this.syncBadge(session); note("已退出公会。"); return;
      }
      if (op === "kick" || op === "uninvite") {
        if (!this.manager.parties.current(session) || session.event || session.wildLab || session.watch || session.seam) {
          fail("session", "请先用当前角色进入普通多人频道。");
        }
        if (!group || group.leader !== actor) fail("leader", "只有现任会长可以执行此操作。");
        if (op === "kick") {
          const member = this.resolve(rest, group.members);
          if (!member || member === actor) fail("target", "请选择唯一匹配的其他公会成员。");
          groups.set(group.id, { ...group, members: group.members.filter((key) => key !== member),
            invites: group.invites.filter((row) => row.to !== member && row.by !== member) });
          this.save(groups);
          const kicked = this.manager.parties.live.get(member);
          if (this.manager.parties.current(kicked)) {
            this.syncBadge(kicked);
            kicked.send({ t: "sys", text: "你已被移出公会：" + group.name });
          }
          note("已移出公会成员。"); return;
        }
        const pending = group.invites.filter((row) => row.until > Date.now());
        const recipient = this.resolve(rest, [...new Set(pending.map((row) => row.to))]);
        if (!recipient) fail("invite", "没有唯一匹配且仍有效的公会邀请。");
        groups.set(group.id, { ...group, invites: pending.filter((row) => row.to !== recipient) });
        this.save(groups);
        const removed = this.manager.parties.live.get(recipient);
        if (this.manager.parties.current(removed)) removed.send({ t: "sys", text: "公会邀请已撤销：" + group.name });
        note("已撤销公会邀请。"); return;
      }
      if (op === "invite" || op === "leader") {
        if (!group || group.leader !== actor) fail("leader", "只有现任会长可以执行此操作。");
        if (op === "leader") {
          const next = this.resolve(rest, group.members);
          if (!next || next === actor) fail("target", "请选择一名可唯一匹配的其他公会成员。");
          groups.set(group.id, { ...group, leader: next });
          this.save(groups); note("已转让会长。"); return;
        }
        const recipient = this.resolve(rest);
        if (!recipient || this.groupOf(recipient) || group.members.some((k) => k.split(":")[0] === recipient.split(":")[0])) {
          fail("target", "请选择唯一可匹配、尚未入会的其他账号角色。");
        }
        if (!this.manager.socialRules.allows(session, this.manager.parties.lookup(recipient), "guildInvite")) {
          fail("privacy", "该角色暂不接收此公会邀请。");
        }
        const now = Date.now(), invites = group.invites.filter((i) => i.until > now);
        if (invites.some((i) => i.to === recipient)) { note("该邀请仍然有效。"); return; }
        if (invites.length >= MAX_INVITES || group.members.length >= MAX_MEMBERS) fail("full", "公会或未处理邀请已达上限。");
        groups.set(group.id, { ...group, invites: [...invites, { to: recipient, by: actor, until: now + WEEK }] });
        this.save(groups);
        note("已发出公会邀请。");
        const peer = this.manager.parties.live.get(recipient);
        if (this.manager.parties.current(peer)) peer.send({ t: "sys", text: "收到公会邀请：" + group.name + "。请在手机公会页查看。" });
        return;
      }
      note("可在手机的社交 → 公会页建会、邀请或加入；会长可用 /guild kick @账号 或 /guild uninvite @账号 管理成员和待确认邀请。");
    } catch (error) {
      if (!(error instanceof ActionError)) this.manager.log("guilds: disk operation failed: " + (error.code || "unknown"));
      note(error instanceof ActionError ? error.message : "公会变更未写入，请稍后重试。");
    }
  }
}
