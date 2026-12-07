/* ============================================================================
   pokemonl 本地版 · 传输层
   把同源的 /ws、/api/presence、/api/line 换成页面内的回环 socket。
   这是一个完整的 WebSocket 形状：readyState / onopen / onmessage / onclose /
   addEventListener / send / close 都有，客户端不需要被改字段。
   ========================================================================== */
(function () {
  "use strict";
  var Native = window.WebSocket;
  if (!Native || Native.__localShim) return;
  /* ?online=1 = use the real self-hosted WebSocket server; default remains local solo. */
  if (new URLSearchParams(location.search).get("online") === "1") {
    console.info("[local] online mode: native WebSocket");
    // The original event board fetches a bare URL. Mark only this multiplayer
    // GET so a server calendar never changes the default Solo ecology.
    var originalFetch = window.fetch;
    if (typeof originalFetch === "function") window.fetch = function (input, init) {
      if ((typeof input === "string" || input instanceof URL) && (!init || !init.method || /^get$/i.test(init.method))) {
        var target;
        try { target = new URL(input, location.href); } catch (e) {}
        if (target && target.origin === location.origin && target.pathname === "/api/events") {
          target.searchParams.set("mode", "online");
          input = target.href;
        }
      }
      return originalFetch.call(window, input, init);
    };
    return;
  }

  function isLocal(url) {
    try {
      var u = new URL(url, location.href);
      return u.host === location.host && (u.pathname === "/ws" || u.pathname === "/api/presence" || u.pathname === "/api/line");
    } catch (e) { return false; }
  }

  function LocalSocket(url, protocols) {
    var u;
    try { u = new URL(url, location.href); } catch (e) { u = null; }
    this.url = String(url);
    this.protocols = protocols || [];
    this.protocol = this.protocols[0] || "pmp";
    this.readyState = 0;
    this.open = false;
    this.bufferedAmount = 0;
    this.binaryType = "blob";
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this._listeners = { open: [], message: [], close: [], error: [] };
    this.channel = u ? Number(u.searchParams.get("n") || 0) : 0;
    this.region = u ? decodeURIComponent(u.searchParams.get("region") || "") : "";
    this.event = u ? Number(u.searchParams.get("ev") || 0) : 0;
    var self = this;
    setTimeout(function () {
      if (self.readyState !== 0) return;
      self.readyState = 1;
      self.open = true;
      self._emit("open", { type: "open", target: self });
    }, 0);
  }

  LocalSocket.prototype._emit = function (type, event) {
    var direct = this["on" + type];
    if (typeof direct === "function") {
      try { direct.call(this, event); } catch (e) { console.error("[local] ws handler", type, e); }
    }
    var list = this._listeners[type] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i].call(this, event); } catch (e) { console.error("[local] ws listener", type, e); }
    }
  };

  LocalSocket.prototype._message = function (data) {
    if (this.readyState !== 1) return;
    this._emit("message", { type: "message", data: data, target: this });
  };

  LocalSocket.prototype.addEventListener = function (type, fn) {
    if (!this._listeners[type]) this._listeners[type] = [];
    if (this._listeners[type].indexOf(fn) < 0) this._listeners[type].push(fn);
  };
  LocalSocket.prototype.removeEventListener = function (type, fn) {
    var list = this._listeners[type];
    if (!list) return;
    var i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  };
  LocalSocket.prototype.dispatchEvent = function (event) {
    if (event && event.type) this._emit(event.type, event);
    return true;
  };

  LocalSocket.prototype.send = function (raw) {
    if (this.readyState !== 1) return;
    var self = this;
    if (raw === "ping") {
      setTimeout(function () { self._message("pong"); }, 0);
      return;
    }
    var msg = null;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "join" && typeof globalThis.__localWelcome === "function") {
      var welcome = null;
      try { welcome = globalThis.__localWelcome(msg, self); } catch (e) { welcome = null; }
      if (welcome) setTimeout(function () { self._message(JSON.stringify(welcome)); }, 0);
      return;
    }
    if (typeof globalThis.__localRoute === "function") {
      setTimeout(function () {
        try { globalThis.__localRoute(msg, self); } catch (e) { console.error("[local] route", e); }
      }, 0);
    }
  };

  LocalSocket.prototype.close = function (code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.open = false;
    var self = this;
    setTimeout(function () {
      self._emit("close", { type: "close", code: code || 1000, reason: reason || "", wasClean: true, target: self });
    }, 0);
  };

  LocalSocket.CONNECTING = 0;
  LocalSocket.OPEN = 1;
  LocalSocket.CLOSING = 2;
  LocalSocket.CLOSED = 3;
  LocalSocket.prototype.CONNECTING = 0;
  LocalSocket.prototype.OPEN = 1;
  LocalSocket.prototype.CLOSING = 2;
  LocalSocket.prototype.CLOSED = 3;

  function LocalWebSocket(url, protocols) {
    if (isLocal(url)) return new LocalSocket(url, protocols);
    return new Native(url, protocols);
  }
  LocalWebSocket.CONNECTING = 0;
  LocalWebSocket.OPEN = 1;
  LocalWebSocket.CLOSING = 2;
  LocalWebSocket.CLOSED = 3;
  LocalWebSocket.prototype = Native.prototype;
  LocalWebSocket.__localShim = true;
  window.WebSocket = LocalWebSocket;
  console.info("[local] transport installed");
})();
