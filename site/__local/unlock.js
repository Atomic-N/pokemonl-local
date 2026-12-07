/* ============================================================================
   pokemonl 本地版 · 离线解锁层 (unlock.js)
   ----------------------------------------------------------------------------
   把客户端自己的引擎当成"本地服务端"：
   - 装假频道 socket → inChannel() 为 true，官方"需要官方服务器"的分支全部打开；
   - 客户端发出去的每条消息进 route()，由本地用 __wr 里的模块执行；
   - 需要下发的用 K.receive(JSON.stringify(...)) 塞回去，走客户端自己的逻辑；
   - 发东西走 __wr.bag.add()，然后让客户端自己存档（存档权威在客户端）。
   ========================================================================== */
(function () {
  "use strict";

  var wr = globalThis.__wr;
  if (!wr || !wr.online) return;
  var K = wr.online;
  if (K.__localUnlocked) return;
  K.__localUnlocked = true;

  function log() {
    try { console.info.apply(console, ["[local]"].concat([].slice.call(arguments))); } catch (e) {}
  }
  /* 延后一拍再发：客户端在 sendSnagNpc 之后才把 z8（待处理的掠夺）记下来，
     同步回包会让它以为没有待处理的掠夺，对手就不会从战斗里消失。 */
  function delayed(msg) { setTimeout(function () { deliver(msg); }, 0); }
  function deliver(msg) {
    try {
      if (typeof K.receive === "function") K.receive(JSON.stringify(msg));
      else if (K.ws && K.ws.onmessage) K.ws.onmessage(JSON.stringify(msg));
    } catch (e) { log("deliver failed", e && e.message); }
  }
  var saveTimer = 0;
  function save() {
    /* 买卖一次就全量存一次会让主线程一卡一卡，这里防抖 1.2 秒 */
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = 0;
      try { K.host && K.host.save && K.host.save(); } catch (e) {}
    }, 1200);
  }
  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    try { K.host && K.host.save && K.host.save(); } catch (e) {}
  }

  /* ================= 采集 ================= */
  var LOOT = {
    chop: [["log", 1, 2, 55], ["charcoal", 1, 1, 4], ["silverPowder", 1, 1, 1]],
    quarry: [["hardStone", 1, 1, 20], ["stardust", 1, 1, 12], ["redShard", 1, 1, 8], ["blueShard", 1, 1, 8],
             ["greenShard", 1, 1, 8], ["yellowShard", 1, 1, 8], ["pearl", 1, 1, 5], ["bigPearl", 1, 1, 2],
             ["nugget", 1, 1, 2], ["rareBone", 1, 1, 2], ["fireStone", 1, 1, 1], ["waterStone", 1, 1, 1],
             ["thunderStone", 1, 1, 1], ["leafStone", 1, 1, 1], ["moonStone", 1, 1, 1], ["sunStone", 1, 1, 1]],
    excavate: [["hardStone", 2, 4, 25], ["stardust", 1, 2, 15], ["redShard", 1, 1, 8], ["blueShard", 1, 1, 8],
               ["pearl", 1, 1, 8], ["nugget", 1, 1, 5], ["sunStone", 1, 1, 3], ["shinyStone", 1, 1, 3],
               ["duskStone", 1, 1, 3], ["dawnStone", 1, 1, 3], ["iceStone", 1, 1, 3], ["helixFossil", 1, 1, 2],
               ["domeFossil", 1, 1, 2], ["oldAmber", 1, 1, 2], ["rootFossil", 1, 1, 1], ["clawFossil", 1, 1, 1],
               ["skullFossil", 1, 1, 1], ["armorFossil", 1, 1, 1]]
  };
  function rollLoot(kind) {
    var table = LOOT[kind] || LOOT.quarry, total = 0, i;
    for (i = 0; i < table.length; i++) total += table[i][3];
    var r = Math.random() * total;
    for (i = 0; i < table.length; i++) {
      r -= table[i][3];
      if (r <= 0) {
        var lo = table[i][1], hi = table[i][2];
        return { id: table[i][0], n: lo + Math.floor(Math.random() * (hi - lo + 1)) };
      }
    }
    return { id: table[0][0], n: 1 };
  }

  var job = null;
  var COOL = {};
  var COOL_KEY = "pml.cool.v1";
  try {
    var savedCool = JSON.parse(localStorage.getItem(COOL_KEY) || "{}");
    for (var ck in savedCool) if (typeof savedCool[ck] === "number" && savedCool[ck] > Date.now()) COOL[ck] = savedCool[ck];
  } catch (e) {}
  function coolKey(id) { return ((wr.wd && wr.wd.key) || "") + "|" + String(id); }
  function persistCool() {
    try {
      var out = {};
      for (var k in COOL) if (COOL[k] > Date.now()) out[k] = COOL[k];
      localStorage.setItem(COOL_KEY, JSON.stringify(out));
    } catch (e) {}
  }
  function coolOf(id) { var t = COOL[coolKey(id)] || 0; return Math.max(0, t - Date.now()); }
  function digReceive(m) { try { wr.digs.receive(m); } catch (e) {} }
  function felled(id, ms) { COOL[coolKey(id)] = Date.now() + ms; persistCool(); digReceive({ op: "site", s: [id, ms, 0] }); }
  function clearMine() { try { wr.digs.mine = null; } catch (e) {} }
  function stillFelled(id) {
    try { var s = wr.digs.seen.get(id); if (s && s.back > wr.digs.clock) return true; } catch (e) {}
    return coolOf(id) > 0;
  }
  function stopJob() { if (job && job.timer) clearTimeout(job.timer); job = null; }
  function kindOf(id) {
    try { var s = wr.digs.site(id); if (s && s.kind) return s.kind; } catch (e) {}
    return "quarry";
  }
  function grant(itemId, n) {
    try { wr.bag.add(itemId, n); log("granted " + itemId + " x" + n); }
    catch (e) { log("bag.add failed", e && e.message); return; }
    save();
  }
  function tick() {
    if (!job) return;
    job.n += 1;
    digReceive({ op: "hit", id: job.id, n: job.n, of: job.of, by: 1 });
    if (job.n >= job.of) {
      var kind = job.kind, id = job.id;
      stopJob();
      var loot = rollLoot(kind === "chop" ? "chop" : kind === "excavate" ? "excavate" : "quarry");
      digReceive({ op: "found", id: id, item: loot.id, n: loot.n });
      felled(id, kind === "chop" ? 300000 : 360000);
      clearMine();
      grant(loot.id, loot.n);
      return;
    }
    job.timer = setTimeout(tick, job.gap);
  }
  function startJob(id, kind, of, gap) {
    stopJob();
    job = { id: id, kind: kind, n: 0, of: of || 4, gap: gap || 700, timer: 0 };
    digReceive({ op: "site", s: [id, 0, 1], name: (K.seen && K.seen.name) || "You" });
    tick();
  }

  /* 绕过"要有会砍树/会挖洞的宝可梦"的门槛 */
  function nearTarget() {
    try { return wr.digs.nearTree() || wr.digs.nearRock() || wr.digs.near() || null; } catch (e) { return null; }
  }
  function wrapDigger() {
    var d = wr.digs;
    if (!d || d.__wrapped) return;
    d.__wrapped = true;
    var guard = function (name) {
      var orig = d[name];
      if (typeof orig !== "function") return;
      d[name] = function () {
        var had = !!job, out;
        try { out = orig.apply(d, arguments); } catch (e) { out = false; }
        if (!job && !had) {
          var t = nearTarget();
          if (t && t.id !== undefined) {
            var kind = t.kind || "quarry";
            startJob(t.id, kind, kind === "chop" ? 5 : 4, 700);
            log("forced " + name + " on " + t.id + " (" + kind + ")");
            return true;
          }
        }
        return out;
      };
    };
    guard("chop"); guard("quarry"); guard("interact");
    log("digger wrapped");
  }

  /* ================= 化石复活 ================= */
  var FOSSIL_DEX = { helixFossil: 138, domeFossil: 140, oldAmber: 142, rootFossil: 345, clawFossil: 347, skullFossil: 408, armorFossil: 410 };
  var settleSeq = 0;
  function monTemplate() {
    try { var box = wr.box; if (box && box.length) for (var i = 0; i < box.length; i++) if (box[i] && box[i].national) return box[i]; } catch (e) {}
    try { var sp = wr.story.book.party ? wr.story.book.party() : null; if (sp && sp.length) return sp[0]; } catch (e) {}
    return null;
  }
  function revive(msg) {
    log("revive asked for " + msg.item);
    var base = String(msg.item || "").replace(/_\d$/, "");
    var dex = FOSSIL_DEX[base];
    if (!dex) { deliver({ t: "dig", op: "no", why: "item", text: "That is not something the machine can wake." }); return; }
    var tier = /_3$/.test(msg.item) ? 3 : /_2$/.test(msg.item) ? 2 : /_1$/.test(msg.item) ? 1 : 0;
    var level = Math.max(5, Math.min(100, 20 + tier * 5));
    var have = 0;
    try { have = wr.bag.count(msg.item); } catch (e) {}
    if (!have) { deliver({ t: "dig", op: "no", why: "item", text: "That fossil is not in your bag." }); return; }
    try { wr.bag.take(msg.item, 1); } catch (e) {}
    var given = false;
    try {
      if (K.host && typeof K.host.givePokemon === "function") {
        K.host.givePokemon({ national: dex, level: level });
        given = true;
      }
    } catch (e) { log("native givePokemon failed: " + (e && e.message)); }
    if (!given) {
      try { wr.bag.add(msg.item, 1); } catch (e2) {}
      deliver({ t: "dig", op: "no", why: "party", text: "The machine is not connected to the local storage." });
      return;
    }
    deliver({ t: "sys", text: "The machine hums... and the fossil is awake." });
    log("revive " + base + " -> national " + dex + " lv" + level + " (native)");
    saveNow();
  }

  /* ================= 价格 / 商店 ================= */
  var PRICE = null, SHOPS = null;
  function loadWiki() {
    if (PRICE && SHOPS) return Promise.resolve();
    return fetch("/wiki/data.json").then(function (r) { return r.json(); }).then(function (j) {
      PRICE = PRICE || {};
      (j.items || []).forEach(function (it) { if (PRICE[it.id] === undefined) PRICE[it.id] = typeof it.price == "number" ? it.price : 100; });
      SHOPS = SHOPS || {};
      (j.shops || []).forEach(function (s) {
        var p = {};
        (s.stock || []).forEach(function (l) { p[l.item] = l.price; });
        SHOPS[s.id] = p;
      });
    }).catch(function () { PRICE = PRICE || {}; SHOPS = SHOPS || {}; });
  }
  function priceOf(id) { if (!PRICE || PRICE[id] === undefined) { loadWiki(); return 100; } return PRICE[id]; }
  function priceAt(martId, itemId) {
    if (SHOPS && martId && SHOPS[martId]) return typeof SHOPS[martId][itemId] == "number" ? SHOPS[martId][itemId] : null;
    return priceOf(itemId);
  }
  function moneyNow() { try { return wr.story.progress.money; } catch (e) { return 0; } }

  function martSettle(msg) {
    /* 商店回包必须"每条都有应答"：客户端买完在等一个带同一个 ask 的回包，
       收不到就会一直显示"请稍候"，看起来就是卡住。所以这里全程兜底。 */
    var ask = msg.ask;
    var reply = function (body) {
      if (ask === undefined) log("mart: reply without ask (" + body.op + ")");
      body.ask = ask;
      deliver(body);
    };
    if (!PRICE || !SHOPS) {
      loadWiki().then(function () { martSettle(msg); }, function () { reply({ t: "mart", op: "no", why: "local", text: "The price list is not loaded." }); });
      return;
    }
    try {
      var lines = msg.lines && msg.lines.length ? msg.lines : [{ item: msg.item, n: msg.n || 1 }];
      var total = 0, i, item, n, unit;
      for (i = 0; i < lines.length; i++) {
        if (!lines[i] || typeof lines[i] !== "object") continue;
        item = lines[i].item || lines[i].id;
        n = lines[i].n || lines[i].qty || 1;
        if (!item) continue;
        unit = priceAt(msg.mart, item);
        if (unit === null) { reply({ t: "mart", op: "no", why: "item", text: "That counter does not sell " + item + "." }); return; }
        total += unit * n;
      }
      if (moneyNow() < total) {
        reply({ t: "mart", op: "no", why: "money", text: "You cannot afford that." });
        return;
      }
      try { wr.story.progress.pay(-total); } catch (e) { reply({ t: "mart", op: "no", why: "local", text: "The till refused the payment." }); return; }
      var given = [], failed = null;
      for (i = 0; i < lines.length; i++) {
        if (!lines[i] || typeof lines[i] !== "object") continue;
        item = lines[i].item || lines[i].id;
        n = lines[i].n || lines[i].qty || 1;
        if (!item) continue;
        var before = 0, after = 0;
        try { before = wr.bag.count(item); wr.bag.add(item, n); after = wr.bag.count(item); } catch (e) { failed = item; }
        if (after < before + n) failed = item;
        if (!failed) given.push(item + "x" + n);
      }
      if (failed || !given.length) {
        try { wr.story.progress.pay(total); } catch (e2) {}
        reply({ t: "mart", op: "no", why: "item", text: "The local build could not put " + (failed || "that") + " in your bag." });
        return;
      }
      reply({ t: "mart", op: "bought" });
      log("mart bought " + given.join(", ") + " for " + total);
      save();
    } catch (e) {
      log("martSettle failed", e && e.message);
      try { reply({ t: "mart", op: "no", why: "local", text: "The local counter failed: " + (e && e.message) }); } catch (e2) {}
    }
  }

  function resetShop() {
    try { if (K.martDue && K.martDue.clear) K.martDue.clear(); } catch (e) {}
    try { if (wr.story && wr.story.shop) { wr.story.shop.busy = false; wr.story.shop.note = ""; } } catch (e) {}
    try { if (wr.story && wr.story.shop && wr.story.shop.h && wr.story.shop.h.refresh) wr.story.shop.h.refresh(); } catch (e) {}
    log("shop state reset");
    return "shop reset";
  }

  function martSell(msg) {
    var item = msg.item, n = msg.n || 1, have = 0;
    try { have = wr.bag.count(item); } catch (e) {}
    if (!have || have < n) { deliver({ t: "mart", op: "no", ask: msg.ask, why: "item", text: "You have none of those to sell." }); return; }
    var listed = priceAt(msg.mart, item);
    var unit = Math.max(1, Math.floor((listed === null ? priceOf(item) : listed) / 2)), money = unit * n;
    try { wr.bag.take(item, n); } catch (e) {}
    var now = 0;
    try { now = wr.bag.count(item); } catch (e) {}
    if (now > have - n) { deliver({ t: "mart", op: "no", ask: msg.ask, why: "item", text: "The counter could not take those." }); return; }
    try { wr.story.progress.pay(money); } catch (e) {}
    deliver({ t: "mart", op: "sold", ask: msg.ask, money: money });
    log("mart sold " + item + " x" + n + " for " + money);
    save();
  }




  /* ================= 掠夺球 / 火箭队 ================= */
  function grantBall(n) {
    var have = 0;
    try { have = wr.bag.count("snagBall"); } catch (e) {}
    try { wr.bag.add("snagBall", n); } catch (e) { log("snagBall add failed", e && e.message); return have; }
    save();
    return have + n;
  }

  /* 把 Rocket 的势力点数拉高：客户端会自己换装、改称号 */
  function joinRocket(points) {
    var f = factionsMap();
    if (!f) return "no progress store";
    var pts = typeof points === "number" ? points : 1200;
    f.set("rocket", pts);
    try { wr.story.progress.version++; } catch (e) {}
    factionStanding();
    try { if (wr.story.book && wr.story.book.mirror) {} } catch (e) {}
    save();
    return pts;
  }

  /* 找当前战斗里对手方的一只宝可梦（sendSnagNpc 要的是一个 actor 号） */
  function battleFoe() {
    var n = wr.world;
    if (!n) return -1;
    var party = {}, i, len = n.alive ? n.alive.length : 0;
    try { (n.party || []).forEach(function (p) { party[p] = 1; }); } catch (e) {}
    var mine = function (i) { return party[i] || (n.owner && n.owner[i] < 0); };
    /* 先按"在战斗里的那一方"找 */
    if (n.battle !== undefined && n.battle >= 0) {
      for (i = 0; i < len; i++) {
        if (!n.alive[i] || mine(i)) continue;
        if (n.owner && n.owner[i] === n.battle && n.kind && n.kind[i] >= 3) return i;
      }
    }
    /* 兜底：任何活着的、属于别人的宝可梦 */
    for (i = 0; i < len; i++) {
      if (!n.alive[i] || mine(i)) continue;
      if (n.kind && n.kind[i] >= 3) return i;
    }
    return -1;
  }

  var consoleSnag = false;
  function snag(msg) {
    var have = 0;
    try { have = wr.bag.count("snagBall"); } catch (e) {}
    if (!have && !consoleSnag) {
      delayed({ t: "snag", op: "result", ok: false, npc: true, species: msg.national });
      log("snag: no snagBall in the bag");
      return;
    }
    /* 从背包扔出的球客户端已经扣过了（k4e 为假时它自己 U.take）；
       只有控制台调 __wr.local.snag() 这条路需要这里补扣。 */
    if (consoleSnag) { try { wr.bag.take("snagBall", 1); } catch (e) {} }
    var species = msg.national || msg.species;
    var level = Math.max(5, Math.min(100, msg.level || 20));
    var given = false;
    try {
      if (species && K.host && typeof K.host.givePokemon === "function") {
        K.host.givePokemon({ national: species, level: level });
        given = true;
      }
    } catch (e) { log("snag givePokemon failed: " + (e && e.message)); }
    delayed({ t: "snag", op: "result", ok: given, npc: true, species: species });
    log("snag " + (species || "?") + (given ? " taken (native)" : " failed (no native path)"));
    if (given) saveNow();
  }

  /* 一条命令搞定：火箭队身份 + 一批掠夺球 */
  function rocket(opts) {
    opts = opts || {};
    var pts = joinRocket(opts.points);
    var balls = grantBall(opts.balls || 300);
    var out = { faction: "rocket", points: pts, snagBalls: balls, note: "throw with __wr.local.snag() while a battle is on" };
    console.log("[local] rocket " + JSON.stringify(out));
    return out;
  }

  /* ================= 树果农场 ================= */
  function farmPlace() { return (wr.wd && wr.wd.key) || ""; }
  function farmHere() {
    var p = farmPlace();
    if (!FARMS[p]) FARMS[p] = {};
    return FARMS[p];
  }
  function farmMine() {
    var p = farmPlace(), n = 0, ch = K.char && K.char.id;
    for (var id in FARMS[p] || {}) if (FARMS[p][id] && FARMS[p][id][3] === ch) n++;
    return n;
  }
  function farmRows() {
    var out = [], p = farmPlace();
    for (var id in FARMS[p] || {}) out.push(FARMS[p][id]);
    return out;
  }
  function farmPush() {
    deliver({ t: "farm", op: "crops", all: true, rows: farmRows(), mine: farmMine() });
  }
  function farmPlant(msg) {
    var plot = msg.plot, berry = msg.berry;
    if (!plot || !berry) { deliver({ t: "farm", op: "no", text: "That plot cannot be planted." }); return; }
    var here = farmHere();
    if (here[plot]) { deliver({ t: "farm", op: "no", text: "That plot already has a crop." }); return; }
    if (farmMine() >= 4) { deliver({ t: "farm", op: "no", text: "You are tending four crops already." }); return; }
    var have = 0; try { have = wr.bag.count(berry); } catch (e) {}
    if (!have) { deliver({ t: "farm", op: "no", text: "You have no " + berry + " to plant." }); return; }
    try { wr.bag.take(berry, 1); } catch (e) {}
    var ch = K.char || {};
    here[plot] = [plot, berry, Date.now(), ch.id || "", ch.name || "Trainer"];
    persistLocal();
    deliver({ t: "farm", op: "got", plot: plot, berry: berry, n: 0, mine: farmMine() });
    farmPush();
    saveNow();
    log("farm planted " + berry + " at " + plot);
  }
  function farmPick(msg) {
    var here = farmHere(), crop = here[msg.plot];
    if (!crop) { deliver({ t: "farm", op: "no", text: "There is nothing planted there." }); return; }
    var n = 2 + Math.floor(Math.random() * 3);
    try { wr.bag.add(crop[1], n); } catch (e) {}
    delete here[msg.plot];
    persistLocal();
    deliver({ t: "farm", op: "got", plot: msg.plot, berry: crop[1], n: n, mine: farmMine() });
    farmPush();
    saveNow();
    log("farm picked " + crop[1] + " x" + n);
  }

  /* ================= 工坊 / 秘密基地 ================= */
  var LOCAL_KEY = "pml.localstate.v1";
  var LAYOUTS = {}, BASES = {}, WORKS = {}, FARMS = {};
  var LEASES = [], HOME_LAYOUTS = {};
  try {
    var ls = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}");
    LAYOUTS = ls.layouts || {};
    BASES = ls.bases || {};
    WORKS = ls.works || {};
    FARMS = ls.farms || {};
    LEASES = ls.leases || [];
    HOME_LAYOUTS = ls.homeLayouts || {};
  } catch (e) {}
  function persistLocal() {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify({ layouts: LAYOUTS, bases: BASES, works: WORKS, farms: FARMS, leases: LEASES, homeLayouts: HOME_LAYOUTS })); } catch (e) {}
  }
  function homePush() {
    deliver({ t: "home", op: "doors", list: [] });
    deliver({ t: "home", op: "market", rates: [], cap: 1 });
    deliver({ t: "home", op: "mine", leases: LEASES.map(function (x) { return { home: x.home, fund: x.fund || 0, since: x.since || 0 }; }) });
    deliver({ t: "home", op: "jobs", list: [] });
  }
  function homeTake(msg) {
    if (!msg.home) { deliver({ t: "home", op: "no", text: "That home is not for let." }); return; }
    if (LEASES.some(function (x) { return x.home === msg.home; })) { homePush(); return; }
    if (LEASES.length >= 1) { deliver({ t: "home", op: "no", text: "You already hold a home in the local build." }); return; }
    var fund = Number(msg.fund) || 0;
    if (fund) { try { wr.story.progress.pay(-fund); } catch (e) {} }
    LEASES.push({ home: msg.home, fund: fund, since: Date.now() });
    persistLocal();
    homePush();
    saveNow();
    log("home rented " + msg.home + " fund=" + fund);
  }
  function homeLayout(msg) {
    if (msg.home) { HOME_LAYOUTS[msg.home] = msg.layout || []; persistLocal(); deliver({ t: "home", op: "layout", home: msg.home, list: msg.layout || [] }); saveNow(); }
  }
  function workJobs() {
    var place = (wr.wd && wr.wd.key) || "";
    var out = [];
    for (var id in WORKS) {
      var w = WORKS[id];
      if (!w || w.place !== place) continue;
      var left = Math.max(0, w.due - Date.now());
      out.push([w.k, w.what, w.national || 0, left, 1, w.name || ""]);
    }
    return out;
  }
  function workRoom(jobs) {
    return { t: "work", place: (wr.wd && wr.wd.key) || "", built: 0, jobs: jobs || workJobs() };
  }
  function workMade(msg, jobId) {
    var what = msg.what;
    var ok = false;
    try {
      if (wr.bag.decorAdd) { wr.bag.decorAdd(what, 1); ok = true; }
    } catch (e) {}
    if (!ok) { try { wr.bag.add(what, 1); ok = true; } catch (e) {} }
    if (jobId && WORKS[jobId]) { delete WORKS[jobId]; persistLocal(); }
    deliver({ t: "work", op: "made", what: what });
    deliver(workRoom());
    log("work made " + what + (ok ? "" : " (nowhere to put it)"));
    save();
  }
  function resumeWorks() {
    for (var id in WORKS) {
      var w = WORKS[id];
      if (!w || typeof w.due !== "number") continue;
      (function (jobId, job) {
        var left = Math.max(0, job.due - Date.now());
        setTimeout(function () { workMade({ what: job.what }, jobId); }, Math.min(left, 24 * 3600 * 1000));
      })(id, w);
    }
  }
  function startWork(msg) {
    var id = "w" + Date.now().toString(36) + Math.floor(Math.random() * 999);
    var place = (wr.wd && wr.wd.key) || "";
    var delay = 5000;
    WORKS[id] = { k: msg.k, what: msg.what, national: 0, due: Date.now() + delay, place: place, name: msg.name || "" };
    persistLocal();
    setTimeout(function () { workMade({ what: msg.what }, id); }, delay);
    deliver(workRoom());
    log("work started " + msg.what);
  }

  /* ================= 阵营任务 ================= */
  function factionsMap() { try { return wr.story.progress.factions; } catch (e) { return null; } }
  function leftMap() { try { return wr.story.progress.left; } catch (e) { return null; } }
  function factionStanding() {
    var f = factionsMap(), l = leftMap(), list = [], left = [], codes = [];
    try { f.forEach(function (v, k) { list.push([k, v]); }); } catch (e) {}
    try { l.forEach(function (v, k) { left.push([k, (v && v.points) || 0, (v && v.at) || 0]); }); } catch (e) {}
    try {
      if (wr.teams && wr.teams.codes && wr.teams.codes.forEach) {
        wr.teams.codes.forEach(function (v, k) { if (v) codes.push([k, v.name, v.at || Date.now()]); });
      }
    } catch (e) {}
    deliver({ t: "faction", op: "standing", list: list, codes: codes, left: left });
    log("faction standing: " + list.length + " codes=" + codes.length);
  }
  function factionMission(msg) {
    var def = null;
    try { def = wr.story.book.byId.get(msg.mission); } catch (e) {}
    var faction = (def && def.faction) || msg.faction || "";
    if (!faction) { refused("faction", "The local build does not know that mission's faction."); return; }
    var f = factionsMap();
    if (!f) { refused("faction", "The local build has no standings for you yet."); return; }
    var now = f.get(faction) || 0;
    var pts = msg.points || (def && def.points) || 10;
    var total = now + pts;
    f.set(faction, total);
    try { wr.story.progress.version++; } catch (e) {}
    deliver({ t: "faction", op: "credit", faction: faction, total: total, points: pts, why: "mission", mission: msg.mission });
    log("faction credit " + faction + " +" + pts + " => " + total);
    save();
  }
  function factionLeave(msg) {
    var f = factionsMap(), l = leftMap();
    if (!f || !l) { refused("faction", "The local build has no standings for you yet."); return; }
    var pts = f.get(msg.faction) || 0;
    f.set(msg.faction, 0);
    l.set(msg.faction, { points: pts, at: Date.now() });
    try { wr.story.progress.version++; } catch (e) {}
    factionStanding();
    save();
  }
  function factionRejoin(msg) {
    var f = factionsMap(), l = leftMap();
    if (!f || !l) { refused("faction", "The local build has no standings for you yet."); return; }
    var kept = (l.get(msg.faction) || {}).points || 0;
    l.delete(msg.faction);
    f.set(msg.faction, kept);
    try { wr.story.progress.version++; } catch (e) {}
    factionStanding();
    save();
  }

  /* ================= 史诗任务 ================= */
  function book() { return wr.story && wr.story.book; }
  function defOf(questId) {
    try {
      var defs = book().epicDefs() || [];
      for (var i = 0; i < defs.length; i++) if (defs[i].id === questId) return defs[i];
    } catch (e) {}
    return null;
  }
  function epicStateSync() {
    try {
      var b = book(), list = [];
      b.epics.forEach(function (st, id) {
        list.push([id, st.stage, Object.entries(st.chose || {}), st.parts || [], b.epicLv.get(id) || 0]);
      });
      deliver({ t: "quest", op: "state", list: list, qp: b.qp, unlocks: [] });
      log("epic state synced: " + list.length + " active");
    } catch (e) { log("epicStateSync failed", e && e.message); }
  }
  function epicStart(msg) {
    var def = defOf(msg.quest);
    if (!def || !def.steps || !def.steps.length) { log("no epic def for " + msg.quest); return; }
    var b = book(), list = [];
    b.epics.forEach(function (st, id) {
      list.push([id, st.stage, Object.entries(st.chose || {}), st.parts || [], b.epicLv.get(id) || 0]);
    });
    if (!b.epics.has(def.id)) list.push([def.id, def.steps[0].id, {}, [], 0]);
    deliver({ t: "quest", op: "state", list: list, qp: b.qp, unlocks: [] });
    log("epic started " + def.id + " at " + def.steps[0].id);
    save();
  }
  function epicAdvance(msg) {
    var def = defOf(msg.quest);
    if (!def || !def.steps || !def.steps.length) { log("no epic def for " + msg.quest); return; }
    var st = null;
    try { st = book().epics.get(msg.quest) || null; } catch (e) {}
    if (!st) { epicStart({ quest: msg.quest }); return; }
    var cur = st.stage;
    if (msg.stage && msg.stage !== cur) { log("epic ignore stale stage " + msg.stage + " (current " + cur + ")"); return; }
    var idx = -1, i;
    for (i = 0; i < def.steps.length; i++) if (def.steps[i].id === cur) { idx = i; break; }
    if (idx < 0) { log("epic unknown stage " + cur); return; }
    var step = def.steps[idx] || {};
    var next = idx + 1 < def.steps.length ? def.steps[idx + 1].id : null;
    deliver({
      t: "quest", op: "credit", quest: msg.quest, stage: cur, next: next,
      flags: Array.isArray(step.flags) ? step.flags : [],
      unlocks: Array.isArray(step.unlocks) ? step.unlocks : [],
      ...(msg.pick !== undefined ? { pick: msg.pick } : {})
    });
    log("epic advanced " + msg.quest + ": " + cur + " -> " + next);
    save();
  }

  /* ================= 地面道具 / 树果 / 机关 ================= */
  /* 客户端在 inChannel() 时把 E 键拾取整件事交给服务端；离线层装了假频道，
     所以这里必须自己收下这条 w 报文，否则按 E 永远没反应。 */
  function worldItem(msg) {
    var op = msg && msg.op;
    if (op !== "take" && op !== "mine" && op !== "pick" && op !== "press" && op !== "hit") {
      deliver({ t: "w", on: 1 });
      return;
    }
    var id = String((msg && msg.id) || "");
    var region = ((wr.wd && wr.wd.key) || "").replace(/^world:/, "");
    var open = op === "press" || op === "hit";
    var flag = (open ? "open." : "item.") + region + "." + id;
    try {
      if (!open && wr.story.progress.has(flag)) {
        deliver({ t: "marks", add: [[flag, 0]], by: K.you });
        deliver({ t: "w", got: { id: id, what: op, items: {} } });
        return;
      }
    } catch (e) {}
    if (open) {
      try { wr.story.progress.set(flag); wr.story.progress.version++; } catch (e) {}
      deliver({ t: "marks", add: [[flag, 0]], by: K.you });
      deliver({ t: "w", ev: [[1, id, 0, 0]], by: K.you });
      saveNow();
      return;
    }
    /* 地面上的球是 pokeBall，路边的树果是场地上那棵树的果实（默认 oran） */
    var item = op === "pick" ? "oranBerry" : "pokeBall";
    var n = op === "pick" ? 2 : 1;
    try { wr.bag.add(item, n); } catch (e) {
      log("world item " + item + " failed: " + (e && e.message));
      deliver({ t: "w", no: { id: id, op: op, why: "items" } });
      return;
    }
    try { wr.story.progress.set(flag); wr.story.progress.version++; } catch (e) {}
    var got = {};
    got[item] = n;
    deliver({ t: "marks", add: [[flag, 0]], by: K.you });
    deliver({ t: "w", got: { id: id, what: op, items: got } });
    saveNow();
    log("world item " + item + " x" + n + " (" + id + ")");
  }

  /* ================= 路由 ================= */
  function refused(of, text) { deliver({ t: "refused", of: of, why: "local", text: text }); }

  var unhandledAt = {};
  var silentTypes = {
    state: 1, s: 1, arrived: 1, active: 1, info: 1, pf: 1, mv: 1, emote: 1,
    heed: 1, door: 1, cross: 1, lift: 1, seat: 1, look: 1, marks: 1, toggles: 1,
    langs: 1, polish: 1, country: 1, tr: 1, tag: 1, safety: 1, reload: 1, friends: 1, fr: 1,
    npc: 1, wev: 1, held: 1, peek: 1, wild: 1, turf: 1
  };
  var unsupported = {
    corner: 1, collector: 1, tourney: 1, tour: 1, table: 1,
    party: 1, nf: 1, boss: 1, raid: 1, pvp: 1, race: 1, duty: 1, ct: 1, fc: 1,
    bet: 1, tw: 1
  };
  function route(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "dig":
        if (msg.op === "start" || msg.op === "hit" || msg.op === "smash") {
          if (stillFelled(msg.id)) {
            digReceive({ op: "no", id: msg.id, why: "gone", text: "That one has already been worked. Come back later." });
            return;
          }
          if (job && job.id === msg.id) {
            if (msg.op === "hit") { if (job.timer) clearTimeout(job.timer); tick(); }
            return;
          }
          var kind = kindOf(msg.id);
          startJob(msg.id, msg.op === "smash" ? "smash" : kind, msg.op === "smash" ? 2 : kind === "chop" ? 5 : 4, 700);
          return;
        }
        if (msg.op === "stop") {
          stopJob(); clearMine();
          if (stillFelled(msg.id)) {
            try { var s = wr.digs.seen.get(msg.id); if (s) felled(msg.id, Math.max(1000, (s.back - wr.digs.clock) * 1000)); } catch (e) {}
          } else digReceive({ op: "site", s: [msg.id, 0, 0] });
          return;
        }
        if (msg.op === "revive") { revive(msg); return; }
        return;

      case "pc": deliver({ t: "pc" }); return;
      case "errand": deliver({ t: "errand", of: msg.op, quest: msg.quest, step: msg.step, since: Date.now() }); return;
      case "w": worldItem(msg); return;

      case "quest":
        if (msg.op === "state") { epicStateSync(); return; }
        /* 史诗任务书发的是 take（start 只是支线任务的 op）：收错名字就等于按了没反应 */
        if (msg.op === "take" || msg.op === "start") { epicStart(msg); return; }
        if (msg.op === "step" || msg.op === "choose" || msg.op === "gather" || msg.op === "class") { epicAdvance(msg); return; }
        if (msg.op === "wear" || msg.op === "deed") { deliver({ t: "quest", op: msg.op, title: msg.title, unlocks: [] }); return; }
        return;

      case "mart":
        if (msg.op === "visit") { deliver({ t: "mart", op: "seen", ask: msg.ask, permit: null }); return; }
        if (msg.op === "buy") { martSettle(msg); return; }
        if (msg.op === "cart") { martSettle(msg); return; }
        if (msg.op === "sell") { martSell(msg); return; }
        deliver({ t: "mart", op: "no", ask: msg.ask, why: "local", text: "The local build does not run that counter yet." });
        return;

      case "wardrobe":
        if (msg.op === "dye") {
          /* 客户端要的是"染色剂物品 id"，不是衣服 id；并把染色剂消耗掉 */
          var dye = msg.colour || msg.piece;
          var had = 0;
          try { had = wr.bag.count(dye); } catch (e) {}
          if (!had) { deliver({ t: "wardrobe", op: "no", text: "You have none of that dye." }); return; }
          try { wr.bag.take(dye, 1); } catch (e) {}
          deliver({ t: "wardrobe", op: "dyed", item: dye });
          log("wardrobe dyed with " + dye);
          save();
          return;
        }
        if (msg.op === "mix") { deliver({ t: "wardrobe", op: "mixed" }); return; }
        deliver({ t: "wardrobe", op: "no", text: "The local build answers dress-up only." });
        return;

      case "npc":
        if (msg.op === "lock") {
          /* 本地就是权威：NPC 锁立即放行，不再等 4 秒超时 */
          deliver({ t: "npc", op: "ok", k: msg.k });
          return;
        }
        return;

      case "home":
        if (msg.op === "take") { homeTake(msg); return; }
        if (msg.op === "layout") { homeLayout(msg); return; }
        if (msg.op === "station") { deliver({ t: "home", op: "stations", home: msg.home, s: {} }); return; }
        if (msg.op === "job") { deliver({ t: "home", op: "jobs", list: [] }); return; }
        homePush();
        return;

      case "farm":
        if (msg.op === "plant") { farmPlant(msg); return; }
        if (msg.op === "pick") { farmPick(msg); return; }
        if (msg.op === "crops") { farmPush(); return; }
        return;

      case "work": {
        if (msg.op === "start") { startWork(msg); return; }
        deliver(workRoom());
        return;
      }

      case "sbase": {
        if (msg.op === "list") { deliver({ t: "sbase", op: "list", bases: Object.keys(BASES).map(function (k) { return BASES[k]; }) }); return; }
        if (msg.op === "carve") {
          var base = { n: msg.n, mine: true, theme: msg.theme || 0, tier: msg.tier || 0, ok: true };
          BASES[msg.n] = base;
          persistLocal();
          deliver({ t: "sbase", op: "mine", base: base });
          log("secret base carved at " + msg.n);
          save();
          return;
        }
        if (msg.op === "decor") {
          var bn = msg.n || Object.keys(BASES)[0] || 1;
          LAYOUTS[bn] = msg.layout;
          persistLocal();
          deliver({ t: "sbase", op: "inside", n: bn, layout: msg.layout, rank: 0 });
          log("secret base decorated: " + bn);
          save();
          return;
        }
        if (msg.op === "drop" || msg.op === "take") { return; }
        deliver({ t: "sbase", op: "no", text: "The local build keeps only your own base." });
        return;
      }

      case "faction":
        if (msg.op === "done") { factionMission(msg); return; }
        if (msg.op === "leave") { factionLeave(msg); return; }
        if (msg.op === "rejoin") { factionRejoin(msg); return; }
        if (msg.op === "keep" || msg.op === "tag" || msg.op === "intel") { return; }
        if (msg.op === "standing") { factionStanding(); return; }
        return;

      /* 道馆代班是真人排班：本地版告诉客户端"没人在代班"，助手就会让你直接找馆主 */
      case "gym":
        deliver({ t: "gym", op: "list", on: [] });
        return;
      case "shift":
        deliver({ t: "shift", op: "yours", post: null });
        return;

      /* 掠夺：把对手的宝可梦抢过来 */
      case "snag":
        if (msg.op === "npc" || msg.op === "throw") { snag(msg); return; }
        if (msg.op === "ball") { return; }
        if (msg.op === "turnin") { deliver({ t: "snag", op: "turnedin", uid: msg.uid }); return; }
        if (msg.op === "rescue" || msg.op === "collect") { return; }
        return;

      case "duel":
      case "trade":
        refused(msg.t, "There is nobody here to " + (msg.t === "duel" ? "battle" : "trade with") + ".");
        return;

      default:
        /* 这些是高频同步/心跳类消息，客户端本来就不等待回包 */
        if (silentTypes[msg.t]) return;
        if (unsupported[msg.t]) {
          refused(msg.t, "This panel is not connected to the local build yet.");
          return;
        }
        if (msg.t && (!unhandledAt[msg.t] || Date.now() - unhandledAt[msg.t] > 10000)) {
          unhandledAt[msg.t] = Date.now();
          log("unhandled channel message: " + msg.t + (msg.op ? "/" + msg.op : ""));
        }
        return;
    }
  }


  function safeRoute(msg) {
    try { route(msg); }
    catch (e) {
      log("route failed for " + (msg && msg.t) + ": " + (e && e.message));
      try {
        if (msg && msg.t === "mart") deliver({ t: "mart", op: "no", ask: msg.ask, why: "local", text: "The counter slipped." });
        else if (msg && msg.t === "dig") digReceive({ op: "no", id: msg.id, why: "local", text: "The rock slipped." });
      } catch (e2) {}
    }
  }

  /* ================= 本地频道 ================= */
  function buildWelcome(join, sock) {
    var ch = K.char || {};
    var region = (join && join.place) || (sock && sock.region) || K.region || "";
    return {
      t: "welcome", you: 1,
      n: sock && typeof sock.channel === "number" ? sock.channel : K.channel || 0,
      region: region,
      in: 0, ho: 0, frames: 0, kept: 0,
      roster: [], perf: 0, bouts: 0,
      now: Date.now(),
      char: ch.id || "",
      name: ch.name || "Trainer",
      user: (K.session && K.session.user) || "local",
      mask: 0, look: ch.look || null, roles: [], fl: null, cc: null, gd: null, sky: null,
      sw: 0, wilds: 0, fights: 0, rv: 0, marks: [], pol: null
    };
  }
  globalThis.__localWelcome = buildWelcome;
  globalThis.__localRoute = safeRoute;

  var connectingPlace = null;
  function ensureChannel(forcePlace) {
    try {
      if (!K.session || !K.char) return;
      var place = forcePlace || (wr.wd && wr.wd.key) || "";
      if (!place || place.indexOf("world:") !== 0) return;
      if (K.ws && K.ws.readyState === 1 && K.region === place) {
        if (!K.joined && Date.now() - (K.__joinAt || 0) > 1500) {
          K.__joinAt = Date.now();
          try { K.join(); } catch (e) { log("join retry failed: " + (e && e.message)); }
        }
        return;
      }
      if (connectingPlace === place) return;
      connectingPlace = place;
      if (K.ws) {
        try { K.ws.onclose = null; K.ws.onmessage = null; K.ws.close(); } catch (e) {}
        K.ws = null;
      }
      if (K.retryAt && K.retryAt > Date.now()) return;
      var ch = K.channel || 0;
      var url = location.origin.replace(/^http/, "ws") + "/ws?region=" + encodeURIComponent(place) + "&n=" + ch + "&c=" + K.char.id;
      var sock = new WebSocket(url, ["pmp", "key." + (K.session.token || "")]);
      K.ws = sock;
      K.region = place;
      K.channel = ch;
      K.joined = false;
      K.status = "connecting";
      sock.onopen = function () {
        connectingPlace = null;
        K.__joinAt = Date.now();
        try { K.heardAt = performance.now(); K.pingAt = 0; K.join(); } catch (e) { log("join failed: " + (e && e.message)); }
      };
      sock.onmessage = function (ev) {
        if (ev.data === "pong") { try { K.heardAt = performance.now(); K.pingAt = 0; } catch (e) {} return; }
        try { K.receive(String(ev.data)); } catch (e) { log("receive failed: " + (e && e.message)); }
      };
      sock.onclose = function () {
        if (K.ws !== sock) return;
        K.ws = null;
        K.joined = false;
        K.status = "offline";
        K.retryAt = Date.now() + 1500;
        connectingPlace = null;
      };
    } catch (e) {
      connectingPlace = null;
      log("ensureChannel failed: " + (e && e.message));
    }
  }

  function help() {
    var out = [
      "pokemonl 本地版 —— 控制台命令",
      "__wr.local.state()            状态（inChannel / wildsDue / 背包 / 采集）",
      "__wr.local.chop()             砍身边最近的树/石头（不需要技能）",
      "__wr.local.grant(id, n)       直接给物品",
      "__wr.local.buy({item,n,mart}) 本地商店买（走这家店的标价）",
      "__wr.local.sell({item,n})     本地商店卖（半价回收）",
      "__wr.local.epicSync()         用任务书自己的状态回灌",
      "__wr.local.epicAdvance({op:'step', quest:'hoenn-meteorite'})  推进史诗",
      "__wr.local.revive({item:'helixFossil'})   化石复活",
      "__wr.local.rocket({balls:300})  火箭队身份 + 一批掠夺球",
      "__wr.local.snag()            战斗中抢走对手的宝可梦",
      "__wr.local.resetSites()       清掉采集点冷却",
      "__wr.local.help()             这份说明"
    ];
    console.log(out.join("\n"));
    return out;
  }


  /* ================= 收集家：本地卖 PC 里的宝可梦 ================= */
  function refUid(ref) {
    if (!ref) return null;
    if (typeof ref === "string") {
      if (ref.charAt(0) === "[") { try { return refUid(JSON.parse(ref)); } catch (e) {} }
      var parts = ref.split(/[:|/]/);
      return parts[parts.length - 1] || null;
    }
    if (Array.isArray(ref)) {
      for (var i = ref.length - 1; i >= 0; i--) if (typeof ref[i] === "string" && ref[i].length > 3) return ref[i];
      return null;
    }
    if (typeof ref === "object") return ref.uid || ref.id || null;
    return null;
  }
  function localCollectorSell(msg) {
    var price = Math.max(0, Number(msg.price) || 0);
    var uid = refUid(msg.ref);
    var box = wr.box || [];
    var removed = false;
    var from = null, at = null;
    if (Array.isArray(msg.ref)) { from = msg.ref[0]; at = Number(msg.ref[1]); }
    else if (msg.ref && typeof msg.ref === "object") { from = msg.ref.from; at = msg.ref.index ?? msg.ref.at; }
    else if (typeof msg.ref === "string") {
      var bits = msg.ref.split(/[:|/]/);
      if (bits.length > 1) { from = bits[0]; at = Number(bits[1]); }
    }
    if (from === "party" || from === 0) {
      try {
        if (wr.care && wr.care.h && at >= 0 && at < (wr.world.party || []).length) {
          wr.care.h.removeFromParty(at);
          removed = true;
        }
      } catch (e) { log("collector party remove failed: " + e.message); }
    }
    if (!removed && uid) {
      for (var i = 0; i < box.length; i++) {
        if (box[i] && box[i].uid === uid) { box.splice(i, 1); removed = true; break; }
      }
    }
    if (!removed && (from === "box" || from === 1) && box[at]) { box.splice(at, 1); removed = true; }
    if (!removed) {
      deliver({ t: "sys", text: "The local collector could not find that Pokémon." });
      return false;
    }
    try { wr.story.progress.pay(price); } catch (e) {}
    settleSeq += 1;
    deliver({ t: "settled", id: "sale" + settleSeq, why: "a sale", delta: { money: price }, rev: 0 });
    saveNow();
    log("collector sold uid=" + uid + " for " + price);
    return true;
  }
  function wrapCollector() {
    if (!K.sendCollector || K.__collectorWrapped) return;
    K.__collectorWrapped = true;
    var original = K.sendCollector.bind(K);
    K.sendCollector = function (msg) {
      if (msg && msg.op === "sell") { localCollectorSell(msg); return true; }
      return original(msg);
    };
  }

  /* 这些模块自带离线分支：关掉它们的 online/ask 就会走本地逻辑 */
  function enableLocalModules() {
    try { if (wr.cooking && wr.cooking.h) wr.cooking.h.online = function () { return false; }; } catch (e) { log("cooking local failed " + e.message); }
    try { if (wr.care && wr.care.h) wr.care.h.ask = function () { return null; }; } catch (e) { log("care local failed " + e.message); }
    try { if (wr.campfires && wr.campfires.h) wr.campfires.h.online = function () { return false; }; } catch (e) { log("campfire local failed " + e.message); }
    try { if (wr.snacks && wr.snacks.h) wr.snacks.h.online = function () { return false; }; } catch (e) { log("snacks local failed " + e.message); }
    try { if (wr.online.table && wr.online.table.h) wr.online.table.h.online = function () { return false; }; } catch (e) { log("corner local failed " + e.message); }
    try { if (wr.online.bouts) wr.online.bouts.decides = function () { return false; }; } catch (e) { log("npc battle local failed " + e.message); }
  }

  wrapDigger();
  wrapCollector();
  enableLocalModules();
  setTimeout(resumeWorks, 3000);
  try { K.wildsDue = function () { return false; }; } catch (e) {}
  try {
    window.addEventListener("pagehide", saveNow);
    document.addEventListener("visibilitychange", function () { if (document.hidden) saveNow(); });
  } catch (e) {}
  ensureChannel();
  setInterval(ensureChannel, 1500);

  try {
    setInterval(function () {
      var shop = wr.story && wr.story.shop;
      if (!shop) return;
      if (shop.busy) {
        if (!shop.__busyAt) shop.__busyAt = Date.now();
        else if (Date.now() - shop.__busyAt > 3000) {
          shop.busy = false;
          shop.__busyAt = 0;
          try { shop.h && shop.h.refresh && shop.h.refresh(); } catch (e) {}
          log("shop busy released by watchdog");
        }
      } else if (shop.__busyAt) shop.__busyAt = 0;
    }, 500);

    var lastPlace = "";
    setInterval(function () {
      var now = Date.now(), ids = Object.keys(COOL), i;
      for (i = 0; i < ids.length; i++) {
        if (COOL[ids[i]] <= now) {
          delete COOL[ids[i]];
          var sid = ids[i].split("|").slice(1).join("|");
          digReceive({ op: "site", s: [sid, 0, 0] });
          persistCool();
        }
      }
      var place = (wr.wd && wr.wd.key) || "";
      if (place && place !== lastPlace) {
        lastPlace = place;
        try { wr.digs.sync(); } catch (e) {}
        if (place.indexOf("world:") === 0) { epicStateSync(); loadWiki(); farmPush(); homePush(); }
      }
      ensureChannel();
    }, 1000);
  } catch (e) {}

  function selfTest() {
    var out = { version: "30", at: new Date().toISOString() };
    try { out.state = wr.local.state(); } catch (e) { out.state = "ERR " + e.message; }
    try { out.epicDefs = book().epicDefs().length; } catch (e) { out.epicDefs = "ERR"; }
    try { out.activeEpics = book().epics.size; } catch (e) {}
    try { var f = []; book().byId.forEach(function (d) { if (d && d.faction && f.indexOf(d.faction) < 0) f.push(d.faction); }); out.factions = f; } catch (e) {}
    try { out.party = (wr.world && wr.world.party) ? wr.world.party.length : "?"; } catch (e) {}
    try { out.box = wr.box ? wr.box.length : "?"; } catch (e) {}
    try {
      var near = nearTarget();
      out.near = near ? { id: near.id, kind: near.kind || "spot" } : null;
    } catch (e) { out.near = "ERR " + e.message; }
    try {
      out.prices = {
        loaded: !!SHOPS,
        pokeBall: priceAt(null, "pokeBall"),
        money: moneyNow(),
        balls: wr.bag.count("pokeBall")
      };
    } catch (e) { out.prices = "ERR " + e.message; }
    console.log("[local] selfTest " + JSON.stringify(out));
    return out;
  }

  wr.local = {
    version: "30",
    selfTest: selfTest,
    warmPrices: loadWiki,
    ensureChannel: ensureChannel,
    saveNow: saveNow,
    rocket: rocket,
    snagBalls: function (n) { return grantBall(n || 100); },
    snag: function () {
      var foe = battleFoe();
      var n = wr.world || {};
      log("snag probe: battle=" + n.battle + " alive=" + (n.alive ? n.alive.length : "?") + " foe=" + foe);
      if (foe < 0) return "现在没有战斗（或者对手不是在战斗里的宝可梦）";
      var ok = false;
      consoleSnag = true;
      try { ok = K.sendSnagNpc(foe, ""); } catch (e) { consoleSnag = false; return "发送失败: " + e.message; }
      consoleSnag = false;
      return ok ? "已投出掠夺球（对手 actor #" + foe + "）" : "客户端拒绝了（可能没在战斗里）";
    },
    help: help, deliver: deliver, grant: grant, route: route,
    chop: function () { var t = nearTarget(); if (!t) return "身边没有可以采集的东西"; startJob(t.id, t.kind || "quarry", t.kind === "chop" ? 5 : 4, 700); return t; },
    buy: function (o) { martSettle({ t: "mart", op: "buy", item: o.item, n: o.n || 1, ask: 1, mart: o.mart }); },
    sell: function (o) { martSell({ t: "mart", op: "sell", item: o.item, n: o.n || 1, ask: 1, mart: o.mart }); },
    epicSync: epicStateSync,
    factionStanding: factionStanding,
    epicAdvance: epicAdvance,
    revive: function (o) { revive({ t: "dig", op: "revive", item: o.item, rev: 0 }); },
    resetShop: resetShop,
    resetSites: function () {
      COOL = {};
      try { localStorage.removeItem(COOL_KEY); } catch (e) {}
      try { wr.digs.seen.clear(); } catch (e) {}
      clearMine();
      stopJob();
      return "cooldowns cleared";
    },
    farmPush: farmPush,
    homePush: homePush,
    heal: function () {
      try { wr.world.healParty(); wr.world.bond.rest(); saveNow(); return "team healed"; }
      catch (e) { return "heal failed: " + e.message; }
    },
    state: function () {
      return {
        inChannel: K.inChannel(), status: K.status, region: K.region,
        wildsDue: (function () { try { return K.wildsDue("world:kanto"); } catch (e) { return "ERR"; } })(),
        place: (wr.wd && wr.wd.key) || null,
        sites: wr.digs ? wr.digs.sites.length : -1,
        job: job && { id: job.id, n: job.n, of: job.of, kind: job.kind },
        money: moneyNow()
      };
    }
  };
  log("offline unlock ready (v29)");
})();