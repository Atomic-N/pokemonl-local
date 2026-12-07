import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validStoredAd, prepareAd, canEnter, publicSign, nativeAd } from "./party-signs.mjs";
import { readPartyTask } from "./party-task.mjs";

const memberKey = (account, character) => account.id + ":" + character.id;
const MAX_BYTES = 4 * 1024 * 1024;

export class PartyService {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.file = path.join(store.dir, "parties.json");
    this.invites = new Map();
    this.live = new Map();
    this.byMember = new Map();
    this.groups = new Map();
    this.locked = false;
    this.load();
  }

  key(session) { return memberKey(session.account, session.character); }
  channel(session) { return this.manager.channels.get(this.manager.key(session.region, session.channel)); }

  lookup(key) {
    const [accountId, charId] = key.split(":");
    const account = Object.values(this.store.accounts.users).find((entry) => entry.id === accountId);
    const character = account && this.store.characterOf(account, charId);
    return character ? { account, character } : null;
  }

  identity(key) {
    const who = this.lookup(key);
    return who ? { user: who.account.user, char: who.character.id, name: who.character.name } : null;
  }

  load() {
    try {
      if (fs.statSync(this.file).size > MAX_BYTES) throw new Error("party file too large");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.groups)) throw new Error("unexpected party file format");
      const known = new Set();
      for (const row of data.groups) {
        if (typeof row?.id !== "string" || !/^[a-f0-9-]{36}$/.test(row.id) || this.groups.has(row.id) ||
            !Array.isArray(row.members) || row.members.length < (row.ad ? 1 : 2) || row.members.length > 4 ||
            (row.ad !== undefined && !validStoredAd(row.ad)) ||
            !row.members.includes(row.leader) || row.members.some((key) => typeof key !== "string" || !/^[0-9a-f]{16}:[0-9a-f]{12}$/.test(key)) ||
            new Set(row.members.map((key) => key.split(":")[0])).size !== row.members.length ||
            row.members.some((key) => known.has(key))) throw new Error("invalid or duplicate party membership");
        for (const key of row.members) known.add(key);
        const members = row.members.filter((key) => this.identity(key));
        const keepAd = row.ad && members.includes(row.leader);
        const task = readPartyTask(row.task, members);
        if (members.length >= (keepAd ? 1 : 2)) this.groups.set(row.id, { id: row.id, members,
          leader: members.includes(row.leader) ? row.leader : members[0], ...(keepAd ? { ad: row.ad } : {}), ...(task ? { task } : {}) });
      }
      this.index();
    } catch (error) {
      if (error.code === "ENOENT") return;
      this.locked = true;
      this.groups.clear();
      this.manager.log("parties: read failed; original file preserved: " + error.message);
    }
  }

  index() {
    this.byMember.clear();
    for (const group of this.groups.values()) for (const key of group.members) this.byMember.set(key, group);
  }

  save(next) {
    if (this.locked) throw new Error("party storage unavailable");
    const text = JSON.stringify({ version: 1, groups: [...next.values()] });
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("party storage limit reached");
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, this.file);
    this.groups = next;
    this.index();
  }

  attach(session) {
    const key = this.key(session);
    this.live.set(key, session);
    session.partyGroup = this.byMember.get(key) ?? null;
  }

  current(session) {
    return session?.joined && this.live.get(this.key(session)) === session &&
      this.store.findByToken(session.token) === session.account &&
      this.store.characterOf(session.account, session.character.id) === session.character;
  }

  recipient(session, msg) {
    if (Number.isSafeInteger(msg.to) && msg.to > 0) return this.channel(session)?.members.get(msg.to);
    if (msg.to !== 0 || typeof msg.user !== "string" || !/^[A-Za-z0-9_.-]{1,32}$/.test(msg.user)) return null;
    const account = this.store.findByName(msg.user);
    if (!account || account === session.account) return null;
    const matches = account.characters.map((char) => this.live.get(memberKey(account, char))).filter((peer) => this.current(peer));
    return matches.length === 1 ? matches[0] : null;
  }

  pruneInvites(now) {
    for (const [sender, invite] of this.invites) if (invite.until < now) this.invites.delete(sender);
  }

  signOf(session) {
    const key = this.key(session);
    const group = this.byMember.get(key);
    return group?.leader === key && group.ad && !group.ad.hide ? publicSign(group.ad, group.members.length) : null;
  }

  token(group) {
    const members = [group.leader, ...group.members.filter((key) => key !== group.leader)].map((key) => {
      const who = this.identity(key);
      return who ? [who.user, who.char, who.name] : null;
    }).filter(Boolean);
    const fallback = { n: members[0]?.[2] || "队伍", g: "", k: "any", hide: true };
    return { id: group.id.replaceAll("-", ""), v: 1, m: members, ad: nativeAd(group.ad ?? fallback) };
  }

  listings() {
    const rows = [];
    for (const group of this.groups.values()) {
      if (!group.ad?.pub) continue;
      const lead = this.live.get(group.leader);
      if (!this.current(lead) || lead.wildLab || lead.watch || lead.seam || lead.event) continue;
      rows.push({ ...publicSign(group.ad, group.members.length), lead: lead.character.name, user: lead.account.user,
        region: lead.region, place: lead.place, ch: lead.channel });
      if (rows.length === 120) break;
    }
    return rows;
  }

  sync(group) {
    if (!group) return;
    const tok = this.token(group);
    for (const key of group.members) {
      const session = this.live.get(key);
      if (!session?.joined) continue;
      const channel = this.channel(session);
      const members = group.members.map((other, index) => {
        const peer = this.live.get(other);
        if (peer?.joined && this.channel(peer) === channel) return { ...this.manager.record(peer), online: true };
        // Native party cards use a negative ID for an elsewhere row.
        return { ...this.identity(other), id: -(index + 1), online: !!peer?.joined };
      });
      const leader = members[group.members.indexOf(group.leader)]?.id ?? 0;
      session.send({ t: "party", op: "state", leader, members, tok });
    }
  }

  membershipChanged(session) {
    const channel = this.channel(session);
    if (!channel || !session.joined) return;
    this.manager.broadcast(channel, {
      t: "roster", upd: [{ id: session.you, inParty: !!session.partyGroup, sign: this.signOf(session) }],
    }, session.you);
  }

  publish(keys) {
    const groups = new Set();
    for (const key of keys) {
      const session = this.live.get(key), group = this.byMember.get(key) ?? null;
      if (group) groups.add(group);
      if (!session?.joined) continue;
      session.partyGroup = group;
      this.membershipChanged(session);
      if (!group) session.send({ t: "party", op: "state", leader: 0, members: [] });
    }
    for (const group of groups) this.sync(group);
  }

  remove(key) {
    const group = this.byMember.get(key);
    if (!group) return;
    const members = group.members.filter((other) => other !== key);
    const next = new Map(this.groups);
    const successor = group.leader === key;
    const ad = successor ? undefined : group.ad;
    if (members.length < (ad ? 1 : 2)) next.delete(group.id);
    else {
      const task = readPartyTask(group.task, members);
      next.set(group.id, { id: group.id, members, leader: successor ? members[0] : group.leader, ...(ad ? { ad } : {}), ...(task ? { task } : {}) });
    }
    this.save(next);
    this.publish(group.members);
  }

  forgetCharacter(account, character) { this.remove(memberKey(account, character)); }

  disconnect(session) {
    this.invites.delete(session);
    for (const [from, invite] of this.invites) if (invite.to === session) this.invites.delete(from);
    const key = this.key(session);
    if (this.live.get(key) === session) this.live.delete(key);
    session.partyGroup = null;
    this.sync(this.byMember.get(key));
  }

  handle(session, msg) {
    const notify = (text) => session.send({ t: "sys", text });
    const key = this.key(session), group = this.byMember.get(key);
    const channel = this.channel(session);
    if (!channel) return;
    if (this.locked) return notify("队伍存档暂不可用，原文件已保留。");
    try {
      switch (msg.op) {
        case "invite": {
          const to = this.recipient(session, msg);
          if (!this.current(to) || to.account.id === session.account.id || this.byMember.has(this.key(to))) {
            return notify("请选择一个在线、只有一个活动角色且未组队的其他账号。");
          }
          if (!this.manager.socialRules.allows(session, to, "partyInvite")) return notify("该角色暂不接收此队伍邀请。");
          if (group && (group.leader !== key || group.members.length >= 4)) return notify("队伍已满，或请由队长发出邀请。");
          const now = Date.now();
          this.pruneInvites(now);
          if ([...this.invites].filter(([from, invite]) => from !== session && invite.to === to).length >= 3) {
            return notify("对方已有等待处理的队伍邀请，请稍后再试。");
          }
          if (now < (session.nextPartyInvite ?? 0)) return notify("请稍后再发邀请。");
          session.nextPartyInvite = now + 1500;
          const id = randomUUID();
          this.invites.set(session, { to, id, until: now + 30000 });
          to.send({ t: "party", op: "invite", id, name: session.character.name });
          if (msg.to === 0) notify("已发出队伍邀请，等待对方回应。");
          return;
        }
        case "answer": {
          this.pruneInvites(Date.now());
          const match = [...this.invites].find(([, invite]) => invite.id === msg.id && invite.to === session);
          if (!match) return notify("这份邀请已失效。");
          const [from, invite] = match, sender = this.key(from);
          this.invites.delete(from);
          const existing = this.byMember.get(sender);
          const canJoin = msg.ok === true && !group && this.current(from) && Date.now() <= invite.until &&
            this.manager.socialRules.allows(from, session, "partyInvite") &&
            (!existing || (existing.leader === sender && existing.members.length < 4 &&
              !existing.members.some((other) => other.startsWith(session.account.id + ":"))));
          if (!canJoin) {
            from.send({ t: "party", op: "answer", ok: false, name: session.character.name });
            if (msg.ok === true) notify("这份邀请已失效。");
            return;
          }
          const nextGroup = existing ? { ...existing, members: [...existing.members, key] } : { id: randomUUID(), leader: sender, members: [sender, key] };
          const next = new Map(this.groups);
          next.set(nextGroup.id, nextGroup);
          this.save(next);
          from.send({ t: "party", op: "answer", ok: true, name: session.character.name });
          this.publish(nextGroup.members);
          return;
        }
        case "sign": {
          if (group && group.leader !== key) return notify("只有队长可以编辑招募。");
          const now = Date.now();
          if (now < (session.nextPartyAd ?? 0)) return notify("请稍后再更新招募。");
          session.nextPartyAd = now + 500;
          const ad = prepareAd(msg.ad, group?.ad);
          if (!ad) return notify("招募名称、分类或口令无效。");
          const nextGroup = group ? { ...group, ad } : { id: randomUUID(), leader: key, members: [key], ad };
          const next = new Map(this.groups);
          next.set(nextGroup.id, nextGroup);
          this.save(next);
          this.publish(nextGroup.members);
          notify(ad.pub ? "已发布到电脑招募板。" : "已保存队伍招募设置。");
          return;
        }
        case "join": {
          if (group) return notify("请先退出当前队伍。");
          const lead = Number.isSafeInteger(msg.to) && msg.to > 0 ? channel.members.get(msg.to) : null;
          if (!this.current(lead) || lead.account.id === session.account.id) return notify("招募已结束或队长不在本频道。");
          const leader = this.key(lead), open = this.byMember.get(leader);
          if (open?.leader !== leader || !open.ad || (open.ad.hide && !open.ad.pub) || open.members.length >= 4 ||
              open.members.some((other) => other.startsWith(session.account.id + ":"))) return notify("招募已结束或队伍已满。");
          const now = Date.now();
          if (now < (session.nextPartyJoin ?? 0)) return notify("请稍后再尝试加入。");
          session.nextPartyJoin = now + 1000;
          if (!canEnter(open.ad, msg.pw)) return notify("招募口令不正确。");
          const next = new Map(this.groups), nextGroup = { ...open, members: [...open.members, key] };
          next.set(open.id, nextGroup);
          this.save(next);
          this.publish(nextGroup.members);
          return;
        }
        case "leave":
          this.remove(key);
          return;
        case "kick": {
          if (!group || group.leader !== key) return notify("只有队长可以移出队员。");
          const whom = msg.who > 0 ? channel.members.get(msg.who) : null;
          const member = whom ? this.key(whom) : msg.who === 0 && typeof msg.user === "string" ?
            group.members.find((other) => this.identity(other)?.user.toLowerCase() === msg.user.toLowerCase()) : null;
          if (!member || member === key || !group.members.includes(member)) return notify("只有队长可以移出队员。");
          return this.remove(member);
        }
        default:
          notify("当前多人队伍支持邀请、接受、退出和队长移出队员。");
      }
    } catch (error) {
      this.manager.log("parties: " + error.message);
      notify("队伍变更未写入，请稍后重试。");
    }
  }
}
