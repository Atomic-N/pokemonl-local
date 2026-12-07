import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleUpgrade } from "./lib/websocket.mjs";
import { Store, dataDir } from "./lib/store.mjs";
import { createApi } from "./lib/api.mjs";
import { createChannelFactory } from "./lib/channel.mjs";
import { ChannelManager } from "./lib/channels.mjs";
import { GatheringService } from "./lib/gathering.mjs";
import { WildLab } from "./lib/wild-lab.mjs";
import { createHandlers, unknownNote } from "./lib/handlers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "site");
const PORT = Number(process.env.PORT || 8420);
const HOST = process.env.HOST || "127.0.0.1";
const TRACE = process.env.TRACE !== "0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
};

fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true });
const logFile = path.join(dataDir, "logs", "server.log");
function log(line) {
  const text = new Date().toISOString() + "  " + line;
  if (process.env.QUIET !== "1") console.log(text);
  try {
    fs.appendFileSync(logFile, text + "\n");
  } catch {}
}

const store = new Store();
for (const m of store.migration || []) {
  log("save migrated: " + m.char + " (" + m.id + ") -> " + m.to + (m.backup ? "  backup=" + m.backup : ""));
}
const channels = new ChannelManager(log, store);
// Expired stalls pack themselves up even when nobody is browsing them.
const stallSweepMs = Number(process.env.STALL_SWEEP_MS ?? 300000);
if (Number.isFinite(stallSweepMs) && stallSweepMs > 0) {
  setInterval(() => {
    try { channels.stalls.sweep(); } catch (error) { log("stall sweep failed: " + (error.message || error)); }
    try { channels.loot.sweep(); } catch (error) { log("loot sweep failed: " + (error.message || error)); }
  }, Math.max(50, stallSweepMs)).unref();
}
const wildLab = new WildLab(store.dir, channels, store);
channels.wildLab = wildLab;
const ctx = {
  store,
  channels,
  wildLab,
  gathering: new GatheringService(store, channels, log),
  log,
  trace: TRACE,
  handlers: {},
  unknown: unknownNote,
  onOpen: null,
  onClose: null,
};
ctx.handlers = createHandlers(ctx);

const api = createApi(store, log, channels);
const channelFactory = createChannelFactory(ctx);


const CDN_DIR = path.join(dataDir, "cdn");
const SPRITE_DIR = path.join(CDN_DIR, "sprites");
const ALLOWED_UPSTREAM = new Set(["raw.githubusercontent.com", "i.ytimg.com", "img.youtube.com", "pokem.onl"]);
let upstreamConfig = {};
try {
  upstreamConfig = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
} catch {}
if (upstreamConfig.proxy && !process.env.HTTPS_PROXY) {
  process.env.NODE_USE_ENV_PROXY = "1";
  process.env.HTTPS_PROXY = upstreamConfig.proxy;
  process.env.HTTP_PROXY = upstreamConfig.proxy;
}

async function fetchUpstream(target, timeout = 20000) {
  const host = new URL(target).hostname;
  if (!ALLOWED_UPSTREAM.has(host)) throw new Error("upstream host not allowed: " + host);
  return await fetch(target, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(timeout) });
}

async function serveSprites(req, res, url) {
  const m = url.pathname.match(/^\/api\/sprites\/(\d{1,5})(\/shiny)?$/);
  if (!m) return send(res, 404, { "content-type": "text/plain" }, "bad sprite");
  const dex = Number(m[1]);
  if (dex < 1 || dex > 20000) return send(res, 404, { "content-type": "text/plain" }, "bad dex");
  const shiny = !!m[2];
  const file = path.join(SPRITE_DIR, dex + (shiny ? "-shiny" : "") + ".bin");
  try {
    const buf = await fsp.readFile(file);
    return send(res, 200, { "content-type": "application/octet-stream", "content-length": buf.length, "cache-control": "public, max-age=31536000, immutable" }, buf);
  } catch {}
  try {
    const up = await fetchUpstream("https://pokem.onl/api/sprites/" + dex + (shiny ? "/shiny" : "") + "?v=2", 15000);
    if (!up.ok) return send(res, up.status, { "content-type": "text/plain" }, "sprite upstream " + up.status);
    const buf = Buffer.from(await up.arrayBuffer());
    fs.mkdirSync(SPRITE_DIR, { recursive: true });
    fs.writeFileSync(file, buf);
    return send(res, 200, { "content-type": "application/octet-stream", "content-length": buf.length, "cache-control": "public, max-age=31536000, immutable" }, buf);
  } catch (e) {
    return send(res, 404, { "content-type": "text/plain; charset=utf-8" }, "sprite not cached: " + (e && e.message));
  }
}

async function serveCdn(req, res, url) {
  const target = url.searchParams.get("u") || "";
  if (!/^https?:\/\//i.test(target)) return send(res, 400, { "content-type": "text/plain" }, "bad target");
  let u;
  try {
    u = new URL(target);
  } catch {
    return send(res, 400, { "content-type": "text/plain" }, "bad url");
  }
  if (!ALLOWED_UPSTREAM.has(u.hostname)) return send(res, 403, { "content-type": "text/plain" }, "host not allowed");
  const rel = path.join(u.hostname, decodeURIComponent(u.pathname.replace(/^\/+/, "")));
  const file = path.join(CDN_DIR, rel);
  const relCheck = path.relative(CDN_DIR, file);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) return send(res, 403, { "content-type": "text/plain" }, "no");
  try {
    const buf = await fsp.readFile(file);
    const ext = path.extname(file).toLowerCase();
    return send(res, 200, { "content-type": MIME[ext] || "application/octet-stream", "content-length": buf.length, "cache-control": "public, max-age=31536000, immutable" }, buf);
  } catch {}
  try {
    const up = await fetchUpstream(target);
    if (!up.ok) return send(res, up.status, { "content-type": "text/plain" }, "upstream " + up.status);
    const buf = Buffer.from(await up.arrayBuffer());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    return send(res, 200, { "content-type": up.headers.get("content-type") || "application/octet-stream", "content-length": buf.length, "cache-control": "public, max-age=31536000, immutable" }, buf);
  } catch (e) {
    return send(res, 504, { "content-type": "text/plain; charset=utf-8" }, "not cached and no internet: " + target);
  }
}

function send(res, status, headers, data) {
  res.writeHead(status, headers);
  res.end(data);
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.join(ROOT, rel);
  const relCheck = path.relative(ROOT, file);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) return send(res, 403, { "content-type": "text/plain" }, "no");
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return send(res, 404, { "content-type": "text/plain; charset=utf-8" }, "not here: " + rel);
  }
  if (stat.isDirectory()) return serveStatic(req, res, new URL(url.pathname + "/", url));
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const headers = {
    "content-type": type,
    ...(rel === "/__local/sw.js" ? { "service-worker-allowed": "/" } : {}),
    "content-length": stat.size,
    "cache-control": ext === ".html" ? "no-store" : "public, max-age=0, must-revalidate",
    "access-control-allow-origin": "*",
  };
  if (req.method === "HEAD") return send(res, 200, headers, Buffer.alloc(0));
  if (ext === ".html") {
    const html = await fsp.readFile(file, "utf8");
    const patch = path.join(ROOT, "__local", "patch.js");
    let out = html;
    if (fs.existsSync(patch)) {
      out = html.replace(
        "</head>",
        '  <script src="/__local/transport.js"></script>\n  <script src="/__local/patch.js"></script>\n</head>',
      );
    }
    return send(res, 200, { "content-type": type, "cache-control": "no-store" }, out);
  }
  const stream = fs.createReadStream(file);
  stream.on("error", () => res.destroy());
  res.writeHead(200, headers);
  stream.pipe(res);
}


/* the game keeps its PokeAPI tables in a local folder of its own; answer those,
   and fetch each one once from upstream, then serve it from data/cdn for good. */
async function servePokeapi(req, res, url) {
  const m = url.pathname.match(/^\/pokeapi\/([0-9a-f]+)\/([A-Za-z0-9._-]+)$/);
  if (!m) return send(res, 404, { "content-type": "text/plain" }, "no");
  const target = "https://raw.githubusercontent.com/PokeAPI/pokeapi/" + m[1] + "/data/v2/csv/" + m[2];
  const fake = new URL(url.href);
  fake.searchParams.set("u", target);
  return serveCdn(req, res, fake);
}


const STARTED = Date.now();

function human(b) {
  if (b > 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + " MB";
  if (b > 1024) return (b / 1024).toFixed(0) + " KB";
  return b + " B";
}

function dirSize(dir) {
  let total = 0, files = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const sub = dirSize(p);
        total += sub.total;
        files += sub.files;
      } else {
        total += fs.statSync(p).size;
        files += 1;
      }
    }
  } catch {}
  return { total, files };
}

async function serveStatus(req, res) {
  const accounts = store.accounts.users || {};
  const users = Object.values(accounts);
  const chars = users.reduce((n, u) => n + (u.characters || []).length, 0);
  const saves = dirSize(path.join(dataDir, "saves"));
  const cdn = dirSize(path.join(dataDir, "cdn"));
  const logs = dirSize(path.join(dataDir, "logs"));
  const site = dirSize(ROOT);
  let tail = "";
  try { tail = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(-25).join("\n"); } catch {}
  const up = Math.round((Date.now() - STARTED) / 1000);
  const esc = (s) => String(s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const rows = [
    ["镜像站点", site.files + " 个文件 / " + human(site.total)],
    ["本地账号", users.length + " 个 · " + chars + " 个角色"],
    ["存档", saves.files + " 个文件 / " + human(saves.total)],
    ["素材缓存 (data/cdn)", cdn.files + " 个文件 / " + human(cdn.total)],
    ["日志", logs.files + " 个文件 / " + human(logs.total)],
    ["解锁层", fs.existsSync(path.join(ROOT, "__local", "unlock.js")) ? "unlock.js 已就位" : "缺失"],
  ].map((r) => "<tr><td>" + esc(r[0]) + "</td><td>" + esc(r[1]) + "</td></tr>").join("");
  const who = users.map((u) => u.user + " · " + (u.characters || []).map((c) => c.name).join(", ")).join("\n") || "（还没有账号）";
  const html = '<!doctype html><meta charset="utf-8"><title>pokemonl 本地版 · 状态</title>' +
    '<style>body{font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;background:#10131c;color:#e8ecf5;margin:0;padding:28px}' +
    'h1{font-size:20px;margin:0 0 4px}small{color:#8b93a7}table{border-collapse:collapse;margin:14px 0;min-width:420px}' +
    'td{padding:4px 14px 4px 0;border-bottom:1px solid #232838}td:first-child{color:#8b93a7}' +
    'pre{background:#181d29;padding:12px;border-radius:8px;overflow:auto;font-size:12px;color:#b7c0d4}a{color:#6ad0ff}</style>' +
    "<h1>pokemonl 本地版 · 状态</h1><small>运行中 " + up + " 秒 · 端口 " + PORT +
    ' · <a href="/">打开游戏</a> · <a href="/?offline">纯离线模式</a></small>' +
    "<table>" + rows + "</table><h3>账号</h3><pre>" + esc(who) + "</pre>" +
    "<h3>最近日志</h3><pre>" + esc(tail) + "</pre>";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://" + (req.headers.host || HOST + ":" + PORT));
  try {
    if (req.method === "OPTIONS") {
      return send(
        res,
        204,
        {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "authorization, content-type",
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        },
        "",
      );
    }
    if (url.pathname === "/__local/status") return await serveStatus(req, res);
    if (url.pathname === "/__cdn/") return await serveCdn(req, res, url);
    if (url.pathname.startsWith("/api/sprites/")) return await serveSprites(req, res, url);
    if (url.pathname.startsWith("/pokeapi/")) return await servePokeapi(req, res, url);
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (url.pathname === "/") {
      log("page opened");
    }
    return await serveStatic(req, res, url);
  } catch (e) {
    if (e?.code === "PAIR_RECOVERY" && !res.headersSent) {
      return send(res, 503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        JSON.stringify({ error: "pair_recovery", reason: "交换已记录，角色存档正在等待恢复。" }));
    }
    log("http error " + url.pathname + ": " + (e && e.stack ? e.stack : e));
    if (!res.headersSent) send(res, 500, { "content-type": "text/plain" }, "server error");
    else res.end();
  }
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", "http://local");
  handleUpgrade(req, socket, head, (conn, r, protocols) => {
    if (url.pathname === "/api/chat/socket") return channels.guildChat.open(conn, url, protocols);
    if (url.pathname === "/ws" || url.pathname === "/api/presence" || url.pathname === "/api/line") {
      if (url.pathname === "/ws") {
        log("channel open " + url.search);
        try {
          channelFactory(conn, req, protocols);
          log("channel bound " + url.search);
        } catch (error) {
          log("channel setup failed " + url.search + ": " + (error && error.stack ? error.stack : error));
          conn.close(1011, "setup failed");
        }
      } else if (url.pathname === "/api/presence") {
        channels.friends.openPresence(conn, url, protocols);
      } else {
        // presence / chat sockets: keep them alive, nothing else to say offline
        conn.ontext = () => {};
      }
      return;
    }
    conn.close(1008, "unknown path");
  });
});

server.listen(PORT, HOST, () => {
  log("pokemonl local server on http://" + HOST + ":" + server.address().port + "  (site: " + ROOT + ")");
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log("stopping (" + sig + ")");
    process.exit(0);
  });
}