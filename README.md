# pokemonl 本地版

把 [pokem.onl](https://pokem.onl) 的前端与全部世界数据镜像到本机，配一个只负责账号和存档的本地服务端（Node，零依赖）。浏览器打开 `http://127.0.0.1:8420` 就能玩。

---

## 一分钟开始

1. 双击 **`启动 pokemonl.cmd`**（最小化开服务窗口并打开浏览器）
2. 页面点 **立即开玩**
3. 第一次选 **游戏文件（ROM）**，只选一次
4. 建本地账号 → 建角色 → 开始游戏

手动启动：

```bat
cd /d E:\AI\pokemonl离线版制作
node server\server.mjs
:: 浏览器打开 http://127.0.0.1:8420/
```

端口被占：`set PORT=8500 && node server\server.mjs`

---

## 架构

- **镜像站**：`site/` 505MB，1109 个文件，包含全部 JS、世界地图 JSON、大地图缩略图、字体与图鉴数据。
- **本地服务端**：只做账号、角色、存档、素材缓存和状态页；不参与游戏规则。
- **传输层**：`site/__local/transport.js` 在游戏主模块前接管同源 `/ws`、`/api/presence`、`/api/line`，用页面内 LoopbackSocket 完成真实的 `join → welcome`、`ping → pong`。
- **解锁层**：`site/__local/unlock.js` 监听回环消息，用客户端自己的 `__wr` 引擎模块执行采集、任务、商店、基地等操作。

默认 `Start as = Solo`：本地回环频道处理单机功能。访问 `http://127.0.0.1:8420/?online=1` 可切换到原生 WebSocket，进入自托管的真实多人频道；该模式使用 `Start as = Online`，不加载本地回环解锁层。

---

## 存档

- 账号表：`data/accounts.json`（含稳定 `id`、token、角色列表）
- 角色存档：`data/saves/<账号id>/<角色id>/MAIN.json`
- 登录只轮换 token，不再改变存档目录；旧 token 目录会按角色 id 自动迁移并保留原目录
- 写入前保留 `MAIN.json.bak`；迁移前会把 `data/` 完整备份到 `data/backups/`
- 游戏每 30 秒、切图、抓怪、战斗结束、切后台和关闭页面时保存

**备份**：复制整个 `data/` 目录即可。**重来**：删掉 `data/accounts.json` 与 `data/saves`。

---

## 功能状态（v29）

| 功能 | 状态 | 说明 |
|---|---|---|
| 探索 / 战斗 / 捕捉 / 进化 / 道馆 / 联盟 | ✅ | 客户端自带逻辑 |
| 野生宝可梦 | ✅ | `K.wildsDue = () => false`，本地生成 |
| 砍树 / 碎岩 / 挖矿 | ✅ | 回环频道驱动 `wr.digs.receive`，产出写背包；冷却按地图 + 采集点持久化 |
| 化石复活 | ✅ | 使用客户端原生 `givePokemon`，不再克隆旧记录 |
| 商店 逛/买/卖/购物车 | ✅ | 先加载 `wiki` 价格，按店铺库存结算，扣钱与加物品保持原子 |
| 史诗任务 | 🟡 | start 不再跳过首步；step/choose 有阶段校验；多人步骤仍是单机替代规则 |
| 支线任务 728 | ✅ | `pc` / `errand` 回包，不再卡“服务器没回应” |
| 阵营任务 | 🟡 | 加分与退队/回队可用，codename 保留 |
| 工坊建造 / 秘密基地 / 衣柜染色 | 🟡 | 基础可用，基地与建造队列写入本地状态，重载后恢复 |
| NPC 训练家对战 | ✅ | `D4.decides=false`，走本地 `j4` 战斗，不再要求远程 roster |
| NPC 对话锁 | ✅ | `npc lock` 立即回 `ok`，不再等 4 秒超时 |
| 精灵中心 / 床 / 白屏治疗 | ✅ | 护士/医生/妈妈锁定时切本地；`vJ` 调用栈直接走 `healParty()`，床与白屏同样回满并设置休息点 |
| 培育屋 / 料理 / 零食 | ✅ | 客户端离线分支；寄养、取蛋、孵化、烹饪都在本地 |
| 树果农场 | ✅ | 本地种植/采摘/4 块上限，按地图持久化 |
| 游戏厅 | ✅ | 客户端本地分支：老虎机、翻牌、轮盘 |
| 住房 | 🟡 | 本地租约与布局；租金/市场是简化规则 |
| 收集家 | 🟡 | 本地收购 PC 里的宝可梦；队伍里的暂不收购 |
| 玩家对战 / 交换 / 道馆代班 / 摆摊 | ⬜ | 真人玩法，本地返回明确提示 |
| 图鉴 6~9 世代贴图 | 🟡 | 首次按需从官方缓存到 `data/cdn/sprites` |

完整说明见 **[docs/what-works.md](docs/what-works.md)**。

---

## 控制台

```js
__wr.local.selfTest()        // 只读自检，不改背包/金钱/任务
__wr.local.state()           // inChannel / wildsDue / 当前采集点
__wr.local.chop()            // 采集身边最近的树或石头
__wr.local.grant("nugget",1)
__wr.local.epicStart({ quest: "hoenn-meteorite" })
__wr.local.epicAdvance({ op: "step", quest: "hoenn-meteorite" })
__wr.local.resetSites()      // 清除采集冷却（同时清客户端 seen）
__wr.local.help()
```

---

## 外部素材与代理

图鉴贴图、叫声、PokeAPI 表由服务端按需缓存到 `data/cdn`。需要代理的机器在 `data/config.json` 写：

```json
{ "proxy": "http://127.0.0.1:7897" }
```

没有代理就留空或删除该文件；已缓存的素材在断网后仍可用。

---

## 目录

```
pokemonl离线版制作/
├─ 启动 pokemonl.cmd / 停止 pokemonl.cmd
├─ site/                整站镜像
│   └─ __local/         transport.js · unlock.js · patch.js · sw.js
├─ server/
│   ├─ server.mjs       静态托管 · /api · /__local/status · /api/sprites 缓存
│   └─ lib/             api.mjs · store.mjs · websocket.mjs · channel.mjs
├─ data/
│   ├─ accounts.json
│   ├─ saves/<账号id>/<角色id>/MAIN.json
│   ├─ backups/
│   ├─ cdn/
│   ├─ logs/
│   └─ config.json      可选代理配置
├─ docs/                what-works.md · protocol.md · 交接.md
└─ _probe/              suite.mjs 等验证脚本
```

---

## 游戏文件（本程序不含 ROM）

| 用途 | 需要 | 必须 |
|---|---|---|
| 城都 / 关都 | 心金或魂银 (NDS) | 是 |
| 神奥 | 白金 / 钻石 / 珍珠 (NDS) | 是 |
| 合众 | 黑 / 白 / 黑2 / 白2 (NDS) | 是 |
| 人物与城镇居民 | 宝可梦巡护员：守护印记 (NDS) | 是 |
| 战斗动画 / 叫声 / 音效 | 绿宝石 (GBA) | 是 |
| 招式效果与音乐 | 不可思议迷宫：天空的探险队 | 可选 |
| 额外战斗音乐 | 竞技场2 / 斗技场 | 可选 |

---

## 排障

| 现象 | 处理 |
|---|---|
| 页面打不开 | 服务窗口是否还在；`node -v` 是否 18+ |
| 端口占用 | `set PORT=8500` 后重启，改开新端口 |
| 断连 / 聊天反复“加入” | 硬刷新确认 `__wr.local.version === "29"`；查看控制台是否有 `no pong` |
| 商店卡住 | 先刷新；仍复现就把 `[local]` 日志最后几行发来 |
| 存档 / 迁移 | 查看 `data/logs/server.log` 的 `save migrated`；备份在 `data/backups` |
| 状态总览 | `http://127.0.0.1:8420/__local/status` |

---

非官方粉丝项目，与任天堂、宝可梦公司、GAME FREAK、Creatures 无关。本仓库不含任何任天堂游戏文件，请只使用你自己拥有的游戏副本。