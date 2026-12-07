# pokem.onl 客户端协议笔记（本地版用的）

版本：`v2026.12.03 / 7139dc5fce9e`（`site/assets/server-url-*.js` 里写死）
前端：Vite 打包，入口 `assets/main-Eusidvu3.js` → `main-Bq-sAPTE.js`（2.9MB，变量名压缩但字符串 key 完整保留）

---

## 1. 服务器地址怎么来的

```js
// server-url-*.js
n = e?.has("offline") ? "" : location.origin   // ?offline 时服务器地址为空串
```

所以：**只要不从 pokem.onl 而是从本机 http://127.0.0.1:8420 打开，前端所有请求自然指向本机**，
不需要改 JS、不需要油猴。

```
yp = ""      → 纯离线（?offline），账号/多角色/频道全关
yp = origin  → 在线模式，走 /api/* 和 /ws
```

---

## 2. REST 接口（本地版已实现的部分）

| 方法 | 路径 | 用途 | 本地实现 |
|---|---|---|---|
| GET | /api/stats | 服务器状态、在线数 | {status:"on",full:false,servers:{am:1}} |
| GET | /api/ping?server=am | 测延迟 | 200 |
| GET | /api/channels?region= | 房间列表 | 一个房间 |
| POST | /api/register {username,password} | 注册 | 落 data/accounts.json |
| POST | /api/login | 登录（返回 token） | 同上 |
| GET | /api/me | 账号 + 角色列表 | 同上 |
| POST | /api/characters {name} | 建角色 | 同上 |
| PATCH/DELETE | /api/characters/:id | 改名 / 删角色 | 同上 |
| GET/PUT/DELETE | /api/save?char=&play=&slot= | 存档读写 | data/saves/<账号id>/<char>/<slot>.json（token 不参与寻址） |
| POST | /api/seat | 选服务器 | {ok:true} |
| GET | /api/world/edits?region=&layers= | 玩家改图（流式） | {"at":<ms>,"rows":[]} |
| GET | /api/mail?char= | 邮件数 | {n:0} |
| POST | /api/claim | 取邮件奖品 | {msgs:[]} |
| GET | /pokeapi/<hash>/*.csv | PokeAPI 表 | 缓存穿透到 data/cdn |

存档报文（PUT /api/save）：

```json
{ "slot":"MAIN", "baseRev":0, "savedAt":1699999999999, "version":1, "data":{}, "journal":null }
```

响应 { rev: 新版本号, own: null }；GET 响应 {rev, savedAt, data, resetAt:0}。

/api/world/edits **不是普通 JSON**，是边生成边发的文本：客户端用增量解析器找 "rows":[，
边读边 parse，遇到 depth 0 的 ] 就认为结束；"at" 用于增量同步。返回普通 JSON 会被判成"加载失败"。

---

## 3. 频道 WebSocket

```
GET /ws?region=world:kanto&n=<频道号>&c=<角色id>
Sec-WebSocket-Protocol: pmp, key.<token>
```

* 另有 /api/presence?c=<id>（好友在线状态）、/api/line?server=am（排队）、
  /ws?...&seam=1（相邻房间边缘同步）、/ws?...&ev=<id>（活动房）。
* 心跳：客户端每 30s 发字符串 ping，服务端回字符串 pong。

### 客户端 → 服务端（join 之后）

```json
{"t":"join","v":6,"place":"world:kanto","look":{},"party":[],"a":[0,0],"m":0,"lg":"zh-hans","nw":1,"fr":1}
```

之后按功能发：state / mv / chat / emote / heed / door / cross / lift / seat（动作同步）、
quest（史诗/阵营）、dig（挖矿/砍树/碎岩/化石）、sbase（秘密基地）、work（基地工作台）、
wardrobe（衣柜染色）、mart（商店买卖）、pc（电脑存取）、party、trade、duel、nf（对战塔）、
tour、tourney、claim（邮件）、safety、toggles、polish …（共 77 种 t）

### 服务端 → 客户端（welcome 必需字段）

```json
{"t":"welcome","you":1,"n":0,"region":"world:kanto","in":1,"ho":1,"frames":0,"kept":0,
 "roster":[],"perf":0,"bouts":0,"now":0,"char":"<角色id>","name":"<名字>","user":"<账号>",
 "mask":0,"look":null,"roles":[],"fl":null,"cc":null,"gd":null,"sky":null,
 "sw":0,"wilds":0,"fights":0,"rv":0,"marks":[],"pol":null}
```

* sw / wilds = 1 表示野生宝可梦由服务端刷；设 0 则本地刷（单机省事，也不会一次性刷满地图）。
* in=1 传送（换图交人），ho=1 房间间交人，frames=1 画面帧同步，kept=1 保留队伍。
* roster 必须是数组（客户端直接 for-of）。

入站消息共 347 个 case（handle(e)），出站 77 个 t；完整清单见
analysis/main-Bq-sAPTE.pretty.js（源码 deminify 后可直接搜 case 标签）。

---

## 4. "需要官方服务器"是怎么拦的

```js
sendDig(e)  { return this.inChannel() ? (this.send({t:"dig", ...e}), true) : false; }
sendQuest(e){ return this.inChannel() ? (this.send({t:"quest", ...e}), true) : false; }
```

inChannel() 就是"频道已连且 joined"。所以只要 welcome 发出去、客户端 joined=true，
这些动作就会真的发给服务端，由服务端决定成败。

要进这个状态，客户端还要满足：

```js
if (!this.shared || this.status === "elsewhere" || !this.session || !this.char || this.touring) return;
```

shared 由设置项 **Start as** 决定（solo → 不连；online → 连）。
游戏里：Esc → 设置 → 游戏 → Start as 切成 Online。

---

## 5. 挖矿/砍树/碎岩/化石（dig）已扒到的报文

客户端发：