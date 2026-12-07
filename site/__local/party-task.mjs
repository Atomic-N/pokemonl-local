// Uses the existing phone/party settings layout; native quest dialogs handle
// acceptance, material delivery and rewards. This card only shares waypoints.
export function mountPartyTask(online, card) {
  if (card.nextElementSibling?.matches("[data-local-party-task]")) return;
  const section = document.createElement("section");
  section.className = "pk-card";
  section.dataset.localPartyTask = "1";
  const el = (tag, className, text = "") => Object.assign(document.createElement(tag), { className, textContent: text });
  const heading = el("p", "pk-section", "队伍共享支线");
  const status = el("p", "pk-note", "读取队伍任务…");
  status.setAttribute("role", "status");
  const info = el("p", "pk-note");
  const rows = el("div", "");
  const field = el("div", "pk-field");
  const choose = el("select", "");
  choose.setAttribute("aria-label", "可共享支线");
  field.append(choose);
  const actions = el("div", "pk-actions");
  let view = null, busy = false;
  function button(action, label) {
    const b = el("button", "pk-cta", label);
    b.type = "button";
    b.dataset.taskAction = action;
    b.addEventListener("click", () => run(action));
    actions.append(b);
    return b;
  }
  const refresh = button("refresh", "刷新");
  const select = button("select", "设为队伍目标");
  const enroll = button("enroll", "报名");
  const claim = button("claim", "领取地标证明");
  const withdraw = button("withdraw", "取消报名");
  const clear = button("clear", "清除目标");
  section.append(heading, info, rows, field, actions, status);
  section.addEventListener("keydown", (e) => e.stopPropagation());
  section.addEventListener("keyup", (e) => e.stopPropagation());
  card.after(section);
  choose.addEventListener("change", () => { select.disabled = busy || !choose.value; });

  function render() {
    const p = view?.plan;
    info.textContent = !view?.inParty ? "加入队伍后，可共同完成到达与地标发现步骤。" :
      p ? p.title + " · 每人仍需接取任务和交付" : "当前没有队伍目标。队长可从自己已接取的支线选择。";
    rows.replaceChildren(...(p?.members ?? []).map((m) => {
      const line = el("div", "pk-person");
      const value = !m.joined ? "未报名" : m.done ? "已完成" : "步骤 " + (m.step + 1) + "/" + p.total + (m.reached ? " · 到达已记" : "");
      line.append(el("span", "pk-person-l", m.name + (m.you ? "（你）" : "")), el("small", "", value));
      return line;
    }));
    const prior = choose.value;
    const available = view?.choices ?? [];
    choose.replaceChildren(...available.map(({ id, title }) => Object.assign(document.createElement("option"), { value: id, textContent: title })));
    if (available.some(({ id }) => id === prior)) choose.value = prior;
    field.hidden = !available.length;
    select.hidden = !available.length;
    enroll.hidden = !p || p.joined;
    withdraw.hidden = !p?.joined;
    clear.hidden = !p || !view?.leader;
    claim.hidden = !p?.joined;
    refresh.disabled = busy;
    select.disabled = busy || !choose.value;
    enroll.disabled = busy || !p?.canEnroll;
    withdraw.disabled = busy;
    clear.disabled = busy;
    claim.disabled = busy || !p?.canClaim;
  }

  async function run(op) {
    if (busy || !section.isConnected) return;
    const char = online.char?.id, token = online.session?.token;
    if (!online.inChannel?.() || !char || !token) { status.textContent = "请先进入多人频道。"; return; }
    busy = true; render();
    try {
      const request = op === "refresh" ? {} : { method: "POST", body: JSON.stringify({ op, quest: choose.value, id: view?.plan?.id }) };
      const response = await fetch("/api/party-task?char=" + encodeURIComponent(char), { cache: "no-store",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...request });
      const result = await response.json();
      if (!section.isConnected || char !== online.char?.id || token !== online.session?.token) return;
      if (!response.ok) { status.textContent = result.reason ?? "共享任务请求未完成。"; return; }
      view = result;
      status.textContent = op === "claim" ? "到达标记已写入你的任务日志。" : result.plan && !result.plan.joined && !result.plan.canEnroll ?
        "请自己去接取同一支线再报名。" : "刷新可查看队友进度；材料和奖励仍由各人处理。";
    } catch { status.textContent = "同步失败，请刷新再试。"; }
    finally { busy = false; if (section.isConnected) render(); }
  }
  render();
  void run("refresh");
}
