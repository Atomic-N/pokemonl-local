import { mountPartyTask } from "./party-task.mjs";

// Add one form to the mirror's existing party settings panel. The server's
// native invite packet still drives the other player's Join/Decline toast.
export function installPartyInvite(online) {
  if (!online || typeof online.sendParty !== "function") return;
  const anchor = 'input[data-ptf="n"]';
  function mount(input) {
    const card = input.closest(".pk-card");
    if (!card || card.previousElementSibling?.matches("[data-local-party-invite]")) return;
    const form = document.createElement("form");
    form.className = "pk-card";
    form.dataset.localPartyInvite = "1";
    const heading = document.createElement("p");
    heading.className = "pk-section";
    heading.textContent = "按账号邀请";
    const field = document.createElement("div");
    field.className = "pk-field";
    const name = document.createElement("input");
    name.id = "pml-party-user";
    name.setAttribute("aria-label", "受邀账号");
    name.placeholder = "账号名（可加 @）";
    name.autocomplete = "off";
    name.maxLength = 33;
    field.append(name);
    const button = document.createElement("button");
    button.type = "submit";
    button.className = "pk-cta";
    button.textContent = "发送邀请";
    const actions = document.createElement("div");
    actions.className = "pk-actions";
    actions.append(button);
    const status = document.createElement("p");
    status.className = "pk-note";
    status.setAttribute("role", "status");
    status.textContent = "对方需在多人频道在线，不必与你同图。";
    form.append(heading, field, actions, status);
    form.addEventListener("keydown", (event) => event.stopPropagation());
    form.addEventListener("keyup", (event) => event.stopPropagation());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!online.inChannel?.()) { status.textContent = "请先进入多人频道。"; return; }
      const group = online.group;
      if (group && (group.leader !== online.myId() || group.members.length >= 4)) {
        status.textContent = "队伍已满，或请队长发送邀请。";
        return;
      }
      const user = name.value.trim().replace(/^@/, "");
      if (!/^[A-Za-z0-9_.-]{1,32}$/.test(user)) { status.textContent = "请输入有效的账号名。"; return; }
      online.sendParty({ op: "invite", to: 0, user });
      status.textContent = "请求已提交，请查看游戏消息。";
    });
    card.before(form);
    mountPartyTask(online, card);
  }
  document.querySelectorAll(anchor).forEach(mount);
  const observer = new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) {
      if (!(node instanceof Element)) continue;
      if (node.matches(anchor)) mount(node);
      else node.querySelectorAll(anchor).forEach(mount);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}
