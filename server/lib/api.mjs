import crypto from "node:crypto";
import { projectErrandSave } from "./errands.mjs";
import { partyTaskView, updatePartyTask } from "./party-task.mjs";
import { ActionError } from "./settlement.mjs";
import { projectTradeSnapshot } from "./trade-mon.mjs";
import { checkWildCaptureSnapshot } from "./wild-capture.mjs";
import { projectMarketStamps } from "./mart.mjs";
import { projectMarketSavvy } from "./mart-savvy.mjs";
import { projectFactionJobs } from "./faction-jobs.mjs";
import { readOutbreakCalendar } from "./world-events.mjs";

const SERVER_ID = "am";
const VERSION = "local-1";

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function body(req, limit = 32 * 1024 * 1024) {
  return await new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

export function createApi(store, log, channels = null) {
  let eventError = "";
  return async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim() || url.searchParams.get("token") || "";
    const method = req.method || "GET";
    const account = store.findByToken(token);
    const need = () => {
      if (!account) {
        json(res, 401, { ok: false, reason: "Log in first." });
        return false;
      }
      return true;
    };

    if (pathname === "/api/party-task" && (method === "GET" || method === "POST")) {
      if (!need()) return;
      if (!channels) return json(res, 503, { error: "party" });
      const char = store.characterOf(account, url.searchParams.get("char"));
      if (!char) return json(res, 404, { error: "character", reason: "未找到该角色。" });
      try {
        if (method === "GET") return json(res, 200, partyTaskView(channels.parties, account, char));
        const request = await body(req, 4096);
        if (store.findByToken(token) !== account) return json(res, 401, { error: "session", reason: "登录状态已变化。" });
        if (!store.characterOf(account, char.id)) return json(res, 404, { error: "character" });
        return json(res, 200, updatePartyTask(channels.parties, account, char, request));
      } catch (error) {
        if (error instanceof ActionError) return json(res, 409, { error: error.why, reason: error.message });
        log("party task: " + error.message);
        return json(res, 503, { error: "storage", reason: "共享任务未写入，请稍后重试。" });
      }
    }

    if (pathname === "/api/parties" && method === "GET") {
      if (!need()) return;
      return json(res, 200, { parties: channels?.parties.listings() ?? [] });
    }

    if (pathname === "/api/wild-lab" && method === "GET") {
      return json(res, 200, channels?.wildLab?.capability() ?? { enabled: false });
    }

    // --- server info -------------------------------------------------------
    if (pathname === "/api/stats") {
      const counts = channels ? channels.counts() : { playing: 0, channels: 0, regions: [] };
      return json(res, 200, {
        status: "on",
        full: false,
        ...counts,
        servers: { [SERVER_ID]: counts.playing },
        protocol: 6,
        version: VERSION,
        client: null,
        stream: null,
        at: Date.now(),
      });
    }
    if (pathname === "/api/ping") return json(res, 200, { ok: true, server: SERVER_ID });
    if (pathname === "/api/seat" && method === "POST") return json(res, 200, { ok: true, server: SERVER_ID });
    if (pathname === "/api/channels") {
      const region = url.searchParams.get("region") || "";
      if (!region) return json(res, 400, { error: "bad region" });
      const list = channels ? channels.channelList(region) : { region, cap: 120, channels: [] };
      return json(res, 200, { share: null, ...list });
    }

    // --- accounts ----------------------------------------------------------
    if (pathname === "/api/register" && method === "POST") {
      const b = await body(req);
      const name = String(b.username || "").trim();
      if (!/^[A-Za-z0-9_.-]{3,16}$/.test(name)) return json(res, 400, { ok: false, reason: "Pick a name of 3 to 16 letters or numbers." });
      if (store.findByName(name)) return json(res, 409, { ok: false, reason: "That name is taken." });
      const acc = store.createAccount(name, b.password);
      log("account created: " + acc.user);
      return json(res, 200, { token: acc.token, user: acc.user, characters: [] });
    }
    if (pathname === "/api/login" && method === "POST") {
      const b = await body(req);
      const acc = store.findByName(b.username);
      if (!acc || !store.checkPassword(acc, b.password)) return json(res, 401, { ok: false, reason: "Wrong name or password." });
      store.relogin(acc);
      channels?.friends.schedulePresence(acc);
      log("login: " + acc.user);
      return json(res, 200, { token: acc.token, user: acc.user, characters: acc.characters });
    }
    if (pathname === "/api/logout" && method === "POST") {
      if (!need()) return;
      if (store.findByToken(token) !== account) return json(res, 401, { ok: false, reason: "登录状态已变化。" });
      // A self-hosted server can be left on a shared machine: signing out
      // retires the token instead of leaving it valid forever.
      store.relogin(account);
      channels?.friends.schedulePresence(account);
      log("logout: " + account.user);
      return json(res, 200, { ok: true });
    }
    if (pathname === "/api/me") {
      if (!need()) return;
      return json(res, 200, {
        user: account.user,
        characters: account.characters,
        deleted: account.deleted || [],
        mod: false,
        roles: [],
        flair: null,
        country: null,
        patreon: null,
        card: null,
        pass: null,
      });
    }
    if (pathname === "/api/email") return json(res, 200, { ok: true, email: null, verified: false });

    // --- characters --------------------------------------------------------
    if (pathname === "/api/characters" && method === "POST") {
      if (!need()) return;
      const b = await body(req);
      const name = String(b.name || "").trim();
      if (name.length < 2) return json(res, 400, { ok: false, reason: "That name is too short." });
      if (account.characters.some((c) => c.name.toLowerCase() === name.toLowerCase()))
        return json(res, 409, { ok: false, reason: "You already have a character by that name." });
      const ch = store.newCharacter(account, name);
      ch.savedAt = Date.now();
      store.saveAccounts();
      log("character created: " + name);
      return json(res, 200, ch);
    }
    const chMatch = pathname.match(/^\/api\/characters\/([0-9a-f]+)(\/restore)?$/);
    if (chMatch) {
      if (!need()) return;
      const ch = store.characterOf(account, chMatch[1]);
      if (!ch) return json(res, 404, { ok: false, reason: "No such character." });
      if (method === "DELETE") {
        store.pairJournal?.beforeMutation(account, ch.id);
        channels?.parties.forgetCharacter(account, ch);
        channels?.guilds.forgetCharacter(account, ch);
        account.characters = account.characters.filter((c) => c.id !== ch.id);
        account.deleted = [...(account.deleted || []), { id: ch.id, name: ch.name, at: Date.now() }];
        store.saveAccounts();
        return json(res, 200, { ok: true });
      }
      if (method === "PATCH") {
        const b = await body(req);
        const name = String(b.name || "").trim();
        if (name.length >= 2) {
          ch.name = name;
          store.saveAccounts();
        }
        return json(res, 200, { ok: true, name: ch.name });
      }
      return json(res, 200, { ok: true });
    }
    if (pathname === "/api/newgame") return json(res, 200, { ok: true });

    // --- saves -------------------------------------------------------------
    if (pathname === "/api/save") {
      if (!need()) return;
      const charId = url.searchParams.get("char") || "";
      const slot = url.searchParams.get("slot") || "MAIN";
      if (!store.characterOf(account, charId)) return json(res, 404, { ok: false, reason: "No such character." });
      if (method === "GET") {
        const saved = store.readSave(account, charId, slot);
        if (!saved) return json(res, 404, { resetAt: 0 });
        return json(res, 200, { rev: saved.rev ?? 0, savedAt: saved.savedAt ?? 0, data: saved.data, resetAt: 0 });
      }
      if (method === "PUT") {
        const b = await body(req);
        const prev = store.readSave(account, charId, slot);
        let authority = prev?.authority;
        if (authority?.receipts?.length) {
          if (b.baseRev !== prev.rev) return json(res, 409, { error: "revision", rev: prev.rev });
          const pending = authority.receipts.at(-1)?.entry;
          if (pending?.rev === prev.rev && (!Array.isArray(b.data?.ledger) || !b.data.ledger.some((row) => row?.id === pending.id))) {
            return json(res, 409, { error: "unsettled", rev: prev.rev });
          }
        }
        if (!projectTradeSnapshot(b.data, authority?.trade)) {
          return json(res, 409, { error: "unsettled", rev: prev.rev, reason: "请同步交易个体后再保存。" });
        }
        if (!checkWildCaptureSnapshot(b.data, prev?.data, authority)) {
          return json(res, 409, { error: "unsettled", rev: prev.rev, reason: "请同步捕获个体和已扣球数量后再保存。" });
        }
        if (!projectErrandSave(b.data, authority) || !projectFactionJobs(b.data, authority)) return json(res, 422, { error: "quest_state", reason: "任务存档格式错误。" });
        if (slot.toUpperCase() === "MAIN" && (!projectMarketStamps(b.data, authority) || !projectMarketSavvy(b.data, authority))) {
          return json(res, 422, { error: "market_state", reason: "市场存档格式错误。" });
        }
        if (authority?.trade?.awaiting?.length) authority = { ...authority, trade: { ...authority.trade, awaiting: [] } };
        if (authority?.wildCaptureSync) { authority = { ...authority }; delete authority.wildCaptureSync; }
        const rev = Math.max(prev?.rev ?? 0, Number(b.baseRev) || 0) + 1;
        const savedAt = Number(b.savedAt) || Date.now();
        store.writeSave(account, charId, slot, {
          rev, savedAt, data: b.data, version: b.version ?? 1, at: Date.now(), ...(authority ? { authority } : {}),
        });
        const ch = store.characterOf(account, charId);
        if (ch && savedAt > (ch.savedAt || 0)) {
          ch.savedAt = savedAt;
          store.saveAccounts();
        }
        return json(res, 200, { rev, own: null });
      }
      if (method === "DELETE") {
        for (const s of store.slotsOf(account, charId)) store.deleteSave(account, charId, s);
        return json(res, 200, { ok: true, resetAt: Date.now() });
      }
    }

    // --- odds and ends the client asks for ---------------------------------
    if (pathname === "/api/mail" && method === "GET") {
      if (!need()) return;
      const char = store.characterOf(account, url.searchParams.get("char"));
      if (!char) return json(res, 404, { ok: false, reason: "No such character." });
      return json(res, 200, { ok: true, n: channels?.mail?.count(account, char.id) ?? 0, mail: [] });
    }
    if (pathname === "/api/claim" && method === "POST") {
      if (!need()) return;
      const request = await body(req, 4096);
      if (store.findByToken(token) !== account) return json(res, 401, { ok: false, reason: "登录状态已变化。" });
      const char = store.characterOf(account, request?.char);
      if (!char) return json(res, 404, { ok: false, reason: "No such character." });
      const mail = channels?.mail;
      if (!mail) return json(res, 503, { ok: false, why: "error", reason: "邮件服务暂不可用。" });
      try {
        return json(res, 200, mail.claim({ account, charId: char.id }, request.rev));
      } catch (error) {
        if (error instanceof ActionError) return json(res, 409, { ok: false, why: error.why, reason: error.message });
        log("mail claim failed");
        return json(res, 503, { ok: false, why: "error", reason: "邮件领取尚未写入，请稍后重试。" });
      }
    }
    if (pathname === "/api/friends" && ["GET", "POST", "DELETE"].includes(method)) {
      if (!need()) return;
      const friends = channels?.friends;
      if (!friends) return json(res, 503, { reason: "好友服务暂不可用。" });
      try {
        if (method === "GET") return json(res, 200, friends.list(account));
        const user = method === "DELETE" ? url.searchParams.get("user") : (await body(req, 4096))?.user;
        if (store.findByToken(token) !== account) return json(res, 401, { reason: "登录状态已变化。" });
        return json(res, 200, friends.mutate(account, user, method === "DELETE"));
      } catch (error) {
        if (error instanceof ActionError) {
          return json(res, error.why === "missing" ? 404 : error.why === "storage" ? 503 : 409, { ok: false, reason: error.message });
        }
        log("friends: " + error.message);
        return json(res, 503, { ok: false, reason: "好友变更尚未写入，请重试。" });
      }
    }
    if (pathname === "/api/safety" && ["GET", "PUT"].includes(method)) {
      if (!need()) return;
      try {
        const rules = channels?.socialRules;
        if (!rules) return json(res, 503, { text: "隐私设置不可用。" });
        if (method === "GET") return json(res, 200, rules.view(account));
        const request = await body(req, 8192);
        if (store.findByToken(token) !== account) return json(res, 401, { text: "登录状态已变化。" });
        return json(res, 200, rules.update(account, request));
      } catch (error) {
        if (error instanceof ActionError) return json(res, error.why === "pin" ? 403 : error.why === "rate" ? 429 : error.why === "storage" ? 503 : 400, { text: error.message });
        log("social rules: write failed");
        return json(res, 503, { text: "隐私设置未保存，请稍后重试。" });
      }
    }
    if (pathname === "/api/grace") return json(res, 200, { ok: true, tickets: 0 });
    if (pathname === "/api/map/players") return json(res, 200, { ok: true, spots: [] });
    if (pathname === "/api/report") return json(res, 200, { ok: true });
    if ((pathname === "/api/letters" && method === "GET") || (method === "POST" && ["/api/letter", "/api/letters/ack"].includes(pathname))) {
      if (!need()) return;
      const letters = channels?.letters;
      if (!letters) return json(res, 503, { text: "信箱暂不可用。" });
      try {
        if (method === "GET") {
          // The unpatched Solo inbox has no acknowledgement protocol.
          if (url.searchParams.get("delivery") !== "1") return json(res, 200, { ok: true, letters: [] });
          const char = store.characterOf(account, url.searchParams.get("char"));
          if (!char) return json(res, 404, { text: "未找到该角色。" });
          return json(res, 200, letters.pull(account, char));
        }
        const request = await body(req, 8192);
        if (store.findByToken(token) !== account) return json(res, 401, { text: "登录状态已变化。" });
        if (pathname === "/api/letter") return json(res, 200, letters.send(account, request));
        const char = store.characterOf(account, request?.char);
        if (!char) return json(res, 404, { text: "未找到该角色。" });
        return json(res, 200, letters.ack(account, char, request.ids));
      } catch (error) {
        if (error instanceof ActionError) return json(res, error.why === "storage" ? 503 : error.why === "rate" ? 429 : 409, { ok: false, text: error.message });
        log("letters: disk operation failed: " + (error.code || "unknown"));
        return json(res, 503, { ok: false, text: "信箱操作尚未写入，请稍后再试。" });
      }
    }
    if (pathname === "/api/credits") return json(res, 200, { ok: true, credits: 0, tiers: [] });
    if (pathname === "/api/rp") return json(res, 200, { ok: true, rp: 0 });
    if (pathname === "/api/account-box") return json(res, 200, { ok: true, box: [], pages: 0 });
    if (pathname === "/api/ladder") return json(res, 200, { ok: true, rows: [], me: null });
    if (pathname === "/api/tourneys") return json(res, 200, { ok: true, tours: [] });
    if (pathname === "/api/stalls" && method === "GET") {
      const where = url.searchParams.get("place") || "";
      return json(res, 200, { ok: true, list: channels?.stalls?.listing(where) ?? [] });
    }
    if (pathname === "/api/stall" && method === "POST") {
      if (!need()) return;
      const request = await body(req, 8192);
      if (store.findByToken(token) !== account) return json(res, 401, { ok: false, why: "error", text: "登录状态已变化。" });
      const char = store.characterOf(account, request?.char);
      if (!char) return json(res, 404, { ok: false, why: "error", text: "未找到该角色。" });
      const session = channels?.parties.live.get(account.id + ":" + char.id);
      if (!channels?.stalls || !channels.parties.current(session)) {
        return json(res, 409, { ok: false, why: "place", text: "请先让当前角色进入普通多人频道再摆摊。" });
      }
      try {
        const result = channels.stalls.handle(session, request);
        return json(res, 200, { ok: true, id: result.packet.id, why: result.packet.why, delta: result.packet.delta,
          rev: result.packet.rev, place: session.place, list: channels.stalls.listing(session.place) });
      } catch (error) {
        if (error instanceof ActionError) return json(res, 409, { ok: false, why: error.why, text: error.message });
        log("stall failed: " + (error.stack || error.message));
        return json(res, 503, { ok: false, why: "storage", text: "摊位操作尚未写入，请稍后重试。" });
      }
    }
    if (pathname === "/api/leaders") return json(res, 200, { groups: [] });
    if (pathname === "/api/cosmetics") return json(res, 200, { rows: [] });
    if (pathname === "/api/plaza/card") return json(res, 200, { ok: true, card: null });
    if (pathname === "/api/guild" && method === "GET") {
      if (!need()) return;
      const char = store.characterOf(account, url.searchParams.get("char"));
      if (!char) return json(res, 404, { text: "未找到自己的角色。" });
      try { return json(res, 200, channels?.guilds.view(account, char) ?? { guild: null, members: [], invites: [] }); }
      catch (error) {
        log("guilds: lookup failed: " + (error.why || "unknown"));
        return json(res, 503, { text: "暂时读不到公会存档。" });
      }
    }
    if (pathname === "/api/board") return json(res, 200, { ok: true, posts: [] });
    if (pathname === "/api/world/edits") {
      // streamed as text: {"at": <ms>, "rows": [ ...edit rows... ]}
      const body = JSON.stringify({ at: Date.now(), rows: [] });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
      return res.end(body);
    }
    if (pathname === "/api/events" && method === "GET") {
      let events = [];
      if (url.searchParams.get("mode") === "online") {
        try {
          events = readOutbreakCalendar(store.dir);
          eventError = "";
        } catch (error) {
          if (eventError !== error.message) log("outbreak calendar: " + error.message);
          eventError = error.message;
        }
      }
      return json(res, 200, { economy: {}, wares: [], events });
    }
    if (pathname === "/api/plaza") return json(res, 200, { ok: true, spots: [], cards: [] });

    log("api (unimplemented): " + method + " " + pathname);
    return json(res, 501, { ok: false, error: "not_implemented", path: pathname });
  };
}