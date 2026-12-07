// Explicit local-game overlay. It observes only the opted-in native socket and
// leaves the game's own encounter, rendering and settlement handlers intact.
const statusLabels = new Map([["BRN", "灼伤"], ["PAR", "麻痹"], ["PSN", "中毒"]]);
const BALLS = [[1, "精灵球"], [3, "超级球"], [4, "高级球"], [22, "大师球"]];
import { strikeMoves, typedStrikeMoves, isCaptureMode, specialBallOptions } from "./wild-rules.mjs";
const hints = {
  taken: "其他玩家已认领这只野怪。", "far": "请走近野怪后再试。",
  expired: "认领已超时。", busy: "请先释放上一只野怪。", site: "当前地图未发现该野怪。",
  "outbreak-ended": "大量出现已结束，认领已释放。", "outbreak-replaced": "大量出现已换期，旧认领已释放。", defeated: "野怪已击倒，等待刷新。", captured: "已捕获，正在同步存档。", released: "已释放认领。",
  "Ball missed the target area": "投球未瞄准野怪，未扣球。", "No such ball in the saved bag": "存档背包没有这种球。",
  "Wait before throwing another ball": "投球冷却中。", "Move is cooling down": "招式冷却中。",
  "Claim this wild Pokémon first": "请先认领目标。", "Too far": "超出招式距离。",
};
const text = (tag, value) => Object.assign(document.createElement(tag), { textContent: value });
const requestId = () => "web-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");

export async function openWildPreview(online) {
  const params = new URLSearchParams(location.search);
  if (!online || params.get("online") !== "1" || params.get("wildlab") !== "1" || document.querySelector("#pml-wild-preview")) return;
  const page = document.createElement("aside");
  page.id = "pml-wild-preview";
  page.setAttribute("aria-label", "野怪观察站");
  page.style.cssText = "position:fixed;top:12px;right:12px;width:min(324px,calc(100vw - 24px));z-index:99999;box-sizing:border-box;padding:14px;border:2px solid #9b8467;border-top:4px solid #c89d57;border-radius:8px;background:#212722;color:#f1e8d5;box-shadow:0 3px 12px #0006;font:13px/1.55 'Microsoft YaHei',sans-serif;pointer-events:auto;max-height:86vh;overflow:auto";
  const label = text("p", "现场测试 / 野怪观察站");
  label.style.cssText = "color:#f4ce88;font-size:16px;font-weight:bold;margin:0 0 5px";
  const state = text("p", "读取实验服配置…"); state.setAttribute("aria-live", "polite"); state.style.margin = "6px 0";
  const actions = document.createElement("div"); actions.style.cssText = "display:flex;gap:5px;flex-wrap:wrap;margin-top:8px";
  const option = (label, value) => { const node = text("option", label); node.value = value; return node; };
  const target = document.createElement("select"); target.setAttribute("aria-label", "实验野怪"); target.id = "wl-target";
  const ball = document.createElement("select"); ball.setAttribute("aria-label", "投球种类"); ball.id = "wl-ball";
  for (const [id, label] of BALLS) ball.append(option(label, id));
  const detail = text("p", ""); detail.id = "wl-detail"; detail.style.margin = "7px 0 0";
  const saveView = text("p", ""); saveView.id = "wl-save"; saveView.style.cssText = "margin:7px 0 0;color:#c7d9bd";
  page.append(label, state, actions, detail, saveView);
  document.body.append(page);
  for (const event of ["keydown", "keyup", "pointerdown", "pointerup", "wheel"]) page.addEventListener(event, (e) => e.stopPropagation());
  const say = (message) => { state.textContent = message; };
  let cfg;
  try {
    const response = await fetch("/api/wild-lab", { cache: "no-store" });
    if (!response.ok) throw Error("HTTP " + response.status);
    cfg = await response.json();
  } catch { say("读取实验服配置失败。"); return; }
  if (!cfg.enabled) { say("此服务端未配置实验频道。"); return; }
  if (cfg.specialBalls) for (const [id, , label] of specialBallOptions) ball.append(option(label, id));

  const Native = window.WebSocket, rows = new Map();
  let armed = false, current = null, you = 0, joined = false, shown = false, here = "", player = null, seq = 0, owned = null, pending = false;
  let actionTimer = 0, operation = 0, lastList = "", terminalNotice = null;
  const button = (id, title, handler) => {
    const node = text("button", title); node.id = id; node.type = "button";
    node.style.cssText = "font:inherit;color:inherit;background:#344438;border:1px solid #7b9275;border-radius:4px;padding:3px 8px;cursor:pointer";
    node.addEventListener("click", async () => { try { await handler(); } catch (e) { end(); say(e.message || "操作失败。"); } });
    actions.append(node); return node;
  };
  const ready = () => typeof online.inChannel === "function" && online.inChannel() && online.here?.() === cfg.region && online.session && online.char;
  const enter = button("wl-enter", "进入实验频道", () => {
    if (!ready()) throw Error("先登录多人游戏并走到 " + cfg.region + " 的室外地图。");
    armed = true; say("切换到实验频道…"); online.connect(cfg.region, cfg.channel);
  });
  const leave = button("wl-leave", "返回普通频道", () => {
    armed = false; online.connect(online.region || cfg.region, 1);
    say("正在返回普通频道。");
  });
  actions.append(target);
  const claim = button("wl-claim", "认领", () => {
    const row = picked(); if (!row) return;
    begin(); send({ t: "wild", op: "claim", id: row.id });
  });
  const release = button("wl-release", "释放", () => {
    if (!owned) return;
    begin(); send({ t: "wild", op: "end", id: owned, why: "released" });
  });
  const strike = button("wl-strike", "使用直击招式", async () => {
    const row = activeTarget(), socket = current, op = begin();
    if (typeof online.commit === "function" && (await online.commit(0)) === null) throw Error("请先让游戏保存队伍。");
    const data = await getSave();
    const allowed = cfg.mode === "typed-v1" ? typedStrikeMoves : strikeMoves;
    const slot = data.party?.findIndex((m) => m?.uid && m.egg === undefined && m.hp !== 0 && m.moves?.some((id) => allowed.has(id))) ?? -1;
    if (slot < 0 || slot > 5) throw Error("当前队伍没有已保存的直击招式。");
    if (!pending || op !== operation) return;
    if (socket !== current || owned !== row.id) throw Error("认领状态已改变，请重试。");
    const mon = data.party[slot], move = mon.moves.findIndex((id) => allowed.has(id));
    send({ t: "fa", c: [[++seq, 0, 2, slot, move, row.id, Math.round(row.x * 100), Math.round(row.z * 100)]], u: [mon.uid] });
  });
  actions.append(ball);
  const capture = button("wl-capture", "投球", async () => {
    const row = activeTarget(), socket = current, op = begin();
    if (typeof online.commit === "function" && (await online.commit(0)) === null) throw Error("请先让游戏保存背包。");
    if (!pending || op !== operation) return;
    if (socket !== current || owned !== row.id) throw Error("认领状态已改变，请重试。");
    const dx = row.x - player[0], dz = row.z - player[1], r = Math.hypot(dx, dz);
    if (r < 0.01 || r > 18) throw Error("请与目标保持一点距离再投球。");
    send({ t: "fa", c: [[++seq, 0, 10, 0, Number(ball.value), Math.round(dx / r * 1000), Math.round(dz / r * 1000), Math.round(r * 100), row.id]], rid: requestId() });
  });
  button("wl-save-read", "读服务端存档", async () => updateSave(await getSave()));
  target.addEventListener("change", render);

  function begin() {
    terminalNotice = null;
    pending = true; clearTimeout(actionTimer);
    actionTimer = setTimeout(() => { end(); say("未收到回执，请先读服务端存档确认结果。"); }, 7000);
    render();
    return ++operation;
  }
  function end() { pending = false; operation++; clearTimeout(actionTimer); render(); }
  function send(packet) {
    if (!current || current.readyState !== Native.OPEN || !joined) throw Error("实验频道尚未连接。");
    current.send(JSON.stringify(packet));
  }
  function picked() { return rows.get(Number(target.value)); }
  function activeTarget() {
    const row = picked();
    if (!row || row.id !== owned || !shown || !player) throw Error("请在室外地图认领目标后再试。");
    return row;
  }
  async function getSave() {
    const token = online.session?.token, id = online.char?.id;
    if (!token || !id) throw Error("请先登录并选中角色。");
    const response = await fetch("/api/save?slot=MAIN&char=" + encodeURIComponent(id), {
      headers: { authorization: "Bearer " + token }, cache: "no-store",
    });
    if (!response.ok) throw Error("还没有可读取的 MAIN 存档。");
    const result = await response.json();
    if (id !== online.char?.id || token !== online.session?.token) throw Error("当前角色已切换。");
    return result.data;
  }
  function updateSave(data) {
    const bag = data?.bag ?? {};
    saveView.textContent = "队伍 " + (data?.party?.length ?? 0) + " / PC " + (data?.box?.length ?? 0) +
      " · 精灵球 " + (bag.pokeBall ?? 0) + " · 大师球 " + (bag.masterBall ?? 0);
  }
  function render() {
    const items = [...rows.values()].map((row) => [row.id, "#" + row.id + " 图鉴 " + row.national + " Lv." + row.level + (row.labOutbreak ? " · 活动" : "")]);
    const packed = JSON.stringify(items);
    if (lastList !== packed) {
      const old = target.value; lastList = packed;
      target.replaceChildren(...(items.length ? items.map(([id, name]) => option(name, id)) : [option("没有可用野怪", "") ]));
      if (items.some(([id]) => String(id) === old)) target.value = old;
    }
    const row = picked();
    const local = joined && shown && here === cfg.region;
    enter.disabled = armed || !ready();
    leave.disabled = !armed;
    claim.disabled = pending || !local || !row || !!owned || !!row.by;
    release.disabled = pending || !owned;
    strike.disabled = pending || !local || cfg.mode === "off" || !row || row.id !== owned;
    capture.disabled = pending || !local || !isCaptureMode(cfg.mode) || !row || row.id !== owned;
    const mark = statusLabels.get(row?.labStatus);
    detail.textContent = row ? "血量 " + Math.round(100 * row.hp) + "% · " +
      (row.by === you && you ? "你已认领" : row.by ? "他人认领" : "未认领") + (mark ? " · " + mark : "") : "当前没有野怪。";
  }
  function packet(e) {
    if (typeof e.data !== "string" || e.data[0] !== "{") return;
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.t === "welcome") { joined = msg.wilds === 1; you = msg.you; say("已进入 " + cfg.region + " 实验频道。"); }
    if (msg.t === "wilds") { rows.clear(); for (const row of msg.list) rows.set(row.id, row); }
    if (msg.t === "wd") {
      for (const row of msg.add ?? []) rows.set(row.id, row);
      for (const [id, x, z, , , by, , , hp] of msg.s ?? []) {
        const row = rows.get(id); if (row) Object.assign(row, { x, z, by, hp });
      }
      for (const [id, status] of msg.labStatus ?? []) { const row = rows.get(id); if (row) row.labStatus = status; }
      for (const id of msg.out ?? []) rows.delete(id);
    }
    if (msg.t === "wild" && ["claimed", "lost", "no"].includes(msg.op)) {
      if (msg.op === "claimed") { owned = msg.id; say("已认领目标。"); }
      else {
        if (msg.op === "lost" && owned === msg.id) owned = null;
        if (msg.op === "lost" && terminalNotice?.why === msg.why && terminalNotice?.target === msg.id) {
          say(terminalNotice.text);
          terminalNotice = null;
        } else say(hints[msg.why] ?? String(msg.why ?? "认领未完成。"));
      }
      end();
    }
    if (msg.t === "y" && pending && msg.a === seq) {
      const warning = msg.n?.[0]?.[1];
      if (warning) say(hints[warning] ?? warning);
      else if (msg.labReward) {
        const { target, item, n } = msg.labReward;
        const text = "击倒奖励：" + item + " ×" + n;
        terminalNotice = { target, why: "defeated", text };
        say(text);
        getSave().then(updateSave).catch(() => {});
      } else if (msg.labCapture) {
        const result = msg.labCapture;
        const notice = result.caught ? "捕获成功。" : "野怪挣脱了，已扣一颗球。";
        const text = notice + (Number.isFinite(result.multiplier) ? " 球倍率 ×" + result.multiplier : "");
        if (result.caught && Number.isFinite(result.multiplier)) terminalNotice = { target: result.target, why: "captured", text };
        say(text);
        getSave().then(updateSave).catch(() => {});
      } else if (msg.labStrike) {
        const { damage, multiplier, status } = msg.labStrike;
        const mark = statusLabels.get(status);
        say(multiplier === 0 ? "属性免疫，未扣血。" : "伤害 " + damage + " · 属性 ×" + multiplier + (mark ? " · " + mark : ""));
      } else say("服务端已判定攻击。");
      end();
    }
    render();
  }
  function attach(socket) {
    current = socket; joined = shown = false; player = null; owned = null; seq = 0; terminalNotice = null; rows.clear(); end();
    socket.addEventListener("message", (e) => { if (current === socket) packet(e); });
    socket.addEventListener("close", () => {
      if (current !== socket) return;
      current = null; joined = shown = false; owned = null; rows.clear(); end();
      if (armed) say("实验频道已断开，可返回普通频道。");
    });
    const nativeSend = socket.send;
    socket.send = function (payload) {
      let msg;
      if (current === socket && typeof payload === "string" && payload[0] === "{") {
        try { msg = JSON.parse(payload); } catch {}
        if (msg?.t === "place" || msg?.t === "join") { here = msg.place; shown = false; }
        if (msg?.t === "arrived") shown = true;
        if (["place", "join", "s"].includes(msg?.t) && Array.isArray(msg.a) && msg.a.slice(0, 2).every(Number.isFinite)) player = msg.a.slice(0, 2);
      }
      return nativeSend.call(this, payload);
    };
  }
  window.WebSocket = new Proxy(Native, {
    construct(ctor, args, proto) {
      let chosen = false;
      try {
        const url = new URL(args[0], location.href);
        const origin = url.protocol.replace(/^ws/, "http") + "//" + url.host;
        chosen = armed && origin === location.origin && url.pathname === "/ws" && url.searchParams.get("region") === cfg.region &&
          url.searchParams.get("n") === String(cfg.channel) && !url.searchParams.has("ev") && !url.searchParams.has("seam") && !url.searchParams.has("watch");
        if (chosen) { url.searchParams.set("wildlab", "1"); args = [url.href, ...args.slice(1)]; }
      } catch {}
      const socket = Reflect.construct(ctor, args, proto);
      if (chosen) attach(socket);
      return socket;
    },
  });
  say("登录后到 " + cfg.region + " 室外进入实验频道。普通频道不会被替换。");
  render(); setInterval(render, 400);
}
