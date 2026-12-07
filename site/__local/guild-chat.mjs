// Keep the native auxiliary chat protocol; add the selected character to its
// same-origin URL, because guild membership is character scoped on this host.
export function installGuildChat(online) {
  const chat = online?.chatSocket;
  if (typeof chat?.tick !== "function" || typeof chat.close !== "function" || online.__localGuildChat) return;
  online.__localGuildChat = true;
  const Native = window.WebSocket;
  window.WebSocket = new Proxy(Native, {
    construct(ctor, args, proto) {
      try {
        const url = new URL(args[0], location.href);
        const origin = url.protocol.replace(/^ws/, "http") + "//" + url.host;
        const id = online.char?.id;
        if (id && origin === location.origin && url.pathname === "/api/chat/socket") {
          url.searchParams.set("c", id);
          args = [url.href, ...args.slice(1)];
        }
      } catch {}
      return Reflect.construct(ctor, args, proto);
    },
  });
  let lastChar = null;
  const tick = chat.tick;
  chat.tick = function (token, at) {
    const char = online.char?.id ?? null;
    if (char !== lastChar) {
      lastChar = char;
      this.close(); this.retryAt = 0; this.retries = 0; this.held = false;
    }
    return tick.call(this, char ? token : null, at);
  };
  // A socket may have been opened while the original client was starting.
  chat.close(); chat.retryAt = 0;
}
