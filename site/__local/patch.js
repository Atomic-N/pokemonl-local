/* pokemonl 本地版：启动时注入的小补丁。
   1) 等游戏把引擎句柄 __wr 挂到 globalThis 后载入解锁层 __local/unlock.js?v=30。
   2) 把 Start as 的判定修回“只看设置值”：上游 setStart() 会把“服务端可达”
      （/api/stats 的 status === "on"）当成要进频道的证据，于是本地服一跑起来
      Solo 就被抬成 channel，shared 变真，客户端随即把捕捉、经验、进化交给一个
      并不做这些结算的服务端（本地 welcome 里 fights: 0），投球就会弹
      “正在重新连接服务器…请稍后再试。”。
   3) 统一“权威裁判”开关：客户端算 fights.on 时要求 welcome 的 fights===1 且
      wilds===1；本地 welcome 恒为 0，所以本地任何时候都不该假称联机。
      meansOnline() 与 world.serverDecides 一律跟随 fights.on，将来本地服真的
      打开权威裁判，它们会自动回到服务器路径。
   4) 注册 Service Worker，把游戏向 GitHub 拉的图鉴素材改走本机缓存。 */
(function () {
  var onlineMode = new URLSearchParams(location.search).get("online") === "1";

  /* ---- 1) Start as 只看设置值 ---------------------------------------------- */
  function pinStartAs(w) {
    var K = w.online;
    if (!K || typeof K.setStart !== "function") return false;
    if (!K.__localStartPinned) {
      K.__localStartPinned = true;
      K.setStart = function (mode) {
        if (!this.enabled) return;
        this.wanted = mode;
        var channel = mode === "online" || mode === "channel";
        if (channel === this.shared && !!this.ws === channel) return;
        this.shared = channel;
        if (!channel) {
          this.disconnect(this.char ? "solo" : "noaccount");
          return;
        }
        this.disconnect(this.char ? "connecting" : "noaccount");
        this.retryAt = 0;
        this.retries = 0;
        this.region = null;
        this.ui.refresh();
      };
      console.info("[local] setStart pinned to the startAs setting");
    }
    var saved = "solo";
    try { saved = w.settings.get("startAs") || "solo"; } catch (e) {}
    var wanted = saved === "online";
    if (K.shared !== wanted) {
      try { K.setStart(wanted ? "online" : "solo"); } catch (e) {}
    }
    return true;
  }

  /* ---- 2) 权威裁判一致性：没有 fights.on 就不假装联机 ---------------------- */
  function guardAuthority(w) {
    var K = w.online;
    if (!K || !K.fights) return false;
    if (!K.__localAuthority) {
      var original = K.meansOnline.bind(K);
      K.meansOnline = function () {
        if (!K.fights || !K.fights.on) return false;
        return original.apply(null, arguments);
      };
      K.__localAuthority = true;
      console.info("[local] meansOnline follows fights.on");
    }
    var z = w.world;
    if (!z || typeof z !== "object") return false;
    var desc = Object.getOwnPropertyDescriptor(z, "serverDecides");
    if (!desc || !desc.get) {
      Object.defineProperty(z, "serverDecides", {
        configurable: true,
        enumerable: true,
        get: function () {
          var net = w.online;
          return !!(net && net.shared && net.fights && net.fights.on);
        },
        set: function () {},
      });
      console.info("[local] serverDecides follows fights.on");
    }
    return true;
  }

  /* ---- 3) 本地裁判：野怪刷新与路边 NPC 对战都交回客户端 -------------------
     welcome 里 wilds=0 / bouts=0，客户端却仍按"联机"处理：wildsDue() 一旦为真
     就不在本地刷野生宝可梦，bouts.decides() 一旦为真就把 NPC 对战交给服务端
     判定，而本地 Node 服并不做这两件事，于是草丛空荡荡、训练家对战卡住。
     wildlab=1 是专门的野怪实验频道，那里保持服务端行为不动。 */
  function keepLocalRules(w) {
    var K = w.online;
    if (!K) return false;
    if (new URLSearchParams(location.search).get("wildlab") !== "1") {
      try { K.wildsDue = function () { return false; }; } catch (e) {}
    }
    try { if (K.bouts) K.bouts.decides = function () { return false; }; } catch (e) {}
    // The Game Corner's slots and roulette have a full single-player branch in
    // the client; the local server runs no table, so let that branch open.
    try { if (K.table && K.table.h) K.table.h.online = function () { return false; }; } catch (e) {}
    return true;
  }

  function keepGuards() {
    var w = globalThis.__wr;
    if (!w || !w.online) return false;
    pinStartAs(w);
    keepLocalRules(w);
    return guardAuthority(w);
  }

  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    var w = globalThis.__wr;
    if (!w || !w.settings || !w.online) {
      if (tries > 2400) clearInterval(timer);
      return;
    }
    clearInterval(timer);
    keepGuards();
    /* 世界对象可能晚于网络层就位，也可能随换图重建：低频幂等校验，装好即无事。 */
    setInterval(keepGuards, 1000);

    try {
      var wanted = onlineMode ? "online" : "solo";
      if (w.settings.get("startAs") !== wanted) {
        w.settings.set("startAs", wanted);
        console.info("[local] Start as -> " + wanted);
      }
    } catch (e) {}

    if (onlineMode && typeof w.online?.chatLog === "function" && !w.online.__localChatLog) {
      var nativeChatLog = w.online.chatLog;
      w.online.__localChatLog = true;
      w.online.chatLog = function (kind, lines) {
        // Upstream case "chatlog" uses one constant key for all channels.
        if (kind === "here" && this.region) kind += ":" + this.region + ":" + this.channel;
        return nativeChatLog.call(this, kind, lines);
      };
    }
    if (onlineMode && w.online) {
      import("/__local/guild-chat.mjs").then(function (module) { module.installGuildChat(w.online); }).catch(function (error) {
        console.error("[local] guild chat", error);
      });
      if (w.phone) import("/__local/letters.mjs").then(function (module) { module.installLetterDelivery(w); }).catch(function (error) {
        console.error("[local] letters", error);
      });
      import("/__local/party-invite.mjs").then(function (panel) { panel.installPartyInvite(w.online); }).catch(function (error) {
        console.error("[local] party invite", error);
      });
    }
    if (onlineMode && new URLSearchParams(location.search).get("wildlab") === "1") {
      import("/__local/wild-preview.mjs").then(function (panel) { return panel.openWildPreview(w.online); }).catch(function (error) {
        console.error("[local] wild preview", error);
      });
    }
    if (!onlineMode) try {
      var s = document.createElement("script");
      s.src = "/__local/unlock.js?v=30";
      s.async = false;
      document.head.appendChild(s);
    } catch (e) {}
  }, 250);

  try {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/__local/sw.js", { scope: "/" }).catch(function () {});
    }
  } catch (e) {}
})();
