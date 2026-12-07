# M1：真正多人基础服实施设计

## 目标

同一频道里的两名玩家能够：

- 同时登录不同账号/角色。
- 互相看到外观、队伍、位置和移动。
- 跨地图后正确显示/隐藏。
- 聊天互相可见。
- 断线后对方及时看到离开，重连不重复占位。

M1 只做“人在同一个世界里”。任务、交易、PvP、Raid 等放在后续里程碑。

## 一、在线端可直接参考的内容

实际读取到：

- https://pokem.onl/api/stats
  - protocol: 6
  - version: v2026.12.04.6
  - 有 playing/channels/regions/servers/devices/services 等运营数据
- https://pokem.onl/api/channels?region=world%3Akanto
  - cap: 120
  - channels: n/count/wilds/colo
  - 示例频道：1、2、101、102、201、202

单节点自托管只需要 n/count/cap/wilds；colo、edge 和多节点服务器映射可以省略。

## 二、当前代码差距

- Channel 是单连接对象，没有频道集合。
- welcome.roster 永远是空数组。
- 没有玩家 id 分配、重复登录替换、跨地图可见性。
- chat 只回发送者。
- /api/stats 的 servers 是写死的 1。
- /api/channels 写死一个 count:1 的频道。
- 断线只清理采集计时器，没有通知其他玩家。

## 三、核心数据结构

### ChannelKey

~~~text
key = region + ":" + channelNumber
例：world:kanto:1
~~~

同一频道里用 place 表示具体地图/房间；place 不同的玩家保留在同一频道，但只广播给可见玩家。

### PlayerSession

~~~js
{
  id,                 // 频道内递增整数
  conn,
  account,
  character,
  region,
  channel,
  place,
  look,
  party,
  card,
  a,                  // [x,z,y,facing,action]
  m,                  // 骑乘/跟随宝可梦
  outs,
  ou,
  fx,
  lg,
  shown,              // arrived 后为 true
  joinedAt,
  lastSeen,
  lastStateAt,
  lastChatAt
}
~~~

### Channel

~~~js
{
  key,
  region,
  n,
  cap: 120,
  members: Map<id, PlayerSession>,
  nextId,
  wildsOn: true
}
~~~

### ChannelManager

~~~js
{
  channels: Map<key, Channel>,
  byConnection: WeakMap<conn, PlayerSession>,
  join(session),
  leave(session, reason),
  move(session, packet),
  setPlace(session, place, a),
  setInfo(session, packet),
  chat(session, text),
  broadcast(channel, packet, exceptId),
  rosterFor(session),
  counts()
}
~~~

## 四、协议细节

### 1. join → welcome

客户端 join 包含：

~~~js
{
  t: "join",
  v: 6,
  place,
  look,
  party,              // [[national, level, nick?], ...]
  a: [x,z,y,facing,action],
  m,
  outs,
  ou,
  lg,
  fr: 1
}
~~~

服务端校验：

- token 能定位账号，c 角色属于该账号。
- v === 6。
- place 是字符串，地图存在。
- a 是有限数值数组，坐标在合理范围。
- party 只保留允许广播的 national/level/nick。
- 同一账号已有连接时，旧连接收到 replaced 并退出。

welcome 示例：

~~~js
{
  t: "welcome",
  you: session.id,
  n: 1,
  region: "world:kanto",
  in: 1,
  ho: 1,
  frames: 0,
  kept: 0,
  roster: [/* 其他玩家，不含自己 */],
  perf: 0,
  bouts: 0,
  now: Date.now(),
  char: character.id,
  name: character.name,
  user: account.user,
  mask: 0,
  look: session.look,
  roles: [],
  fl: null,
  cc: null,
  gd: null,
  sky: null,
  sw: 0,
  wilds: 1,
  fights: 0,
  rv: 0,
  marks: [],
  pol: null
}
~~~

新玩家加入后，对其他成员广播：

~~~js
{ t: "roster", add: [playerRecord] }
~~~

### 2. roster 记录

~~~js
{
  id,
  user,
  char,
  name,
  place,
  look,
  party,
  card,
  inParty: false,
  lg
}
~~~

后续外观、队伍、卡片变化用：

~~~js
{ t: "roster", upd: [{ id, look, party, card, place }] }
~~~

离开用：

~~~js
{ t: "roster", del: [id] }
~~~

### 3. arrived

玩家地图资源加载完成后发送：

~~~js
{ t: "arrived" }
~~~

服务端把 shown 设为 true。只有 shown 的玩家进入别人的可见广播集合；避免玩家还停在加载页就出现在地图里。

### 4. place 跨地图

~~~js
{ t: "place", place, a, site?, watch? }
~~~

处理：

1. 校验目标地图。
2. 更新 session.place 和 a。
3. 清理旧位置状态。
4. shown=false，等待新的 arrived。
5. 对旧 place 玩家广播 roster.del 或 out。
6. 对新 place 玩家广播 roster.add。
7. 返回必要的世界状态；M1 可以先用空 marks/sites。

### 5. s 移动同步

客户端发送：

~~~js
{
  t: "s",
  a: [x,z,y,facing,action],
  m,
  outs,
  ou,
  nb,
  ts,
  v,
  mv,
  fx
}
~~~

M1 先白名单转发字段：

~~~js
{
  t: "s",
  id: session.id,
  a: session.a,
  m: session.m,
  outs: session.outs,
  ou: session.ou,
  ts: session.ts,
  v: session.v,
  mv: session.mv,
  fx: session.fx
}
~~~

校验：

- 数值有限，数组长度受限。
- 坐标变化过大时按地图切换处理，不直接接受瞬移。
- 最低发送间隔约 50ms，超出频率只保留最新状态。
- nb、b、bh 等战斗/事件字段留给后续模块。

客户端 case s 已会调用 stateIn，无需改客户端。

优化：后续可把多个 s 合并成 f.p；M1 单条 s 更简单，也足够验证。

### 6. info 外观和队伍

客户端发送：

~~~js
{ t: "info", look, party, card, tower, away, run }
~~~

服务端只接受白名单字段，并广播 roster.upd。desk/cy/lg 也走 info。

### 7. chat 广播

当前实现只回发送者，改为：

~~~js
{
  t: "chat",
  from: session.id,
  name: character.name,
  user: account.user,
  text
}
~~~

发送给当前频道成员，包括发送者。

规则：

- trim 后 1..240 字符。
- 每人每秒最多 2 条，突发最多 5 条。
- 过滤控制字符。
- /who 在服务端或客户端用 roster 计算。
- 私聊 /w 暂放 M4。

### 8. ping/pong

保留现有字符串协议：

~~~text
客户端 → ping
服务端 → pong
~~~

30 秒无消息可主动清理；断线时 leave() 必须广播 roster.del。

## 五、REST API 改法

### /api/channels?region=world:kanto

~~~js
{
  region: "world:kanto",
  cap: 120,
  channels: [
    { n: 1, count: 2, wilds: 1 }
  ]
}
~~~

人数取 Channel.members.size；空频道可从列表省略，但客户端选择逻辑要保留一个可进入频道。

### /api/stats

~~~js
{
  status: "on",
  full: false,
  playing: 总在线数,
  channels: 活跃频道数,
  regions: [
    { region, players, label }
  ],
  servers: { local: 总在线数 },
  protocol: 6,
  version: "local-m1",
  at: Date.now()
}
~~~

客户端主要使用 status/full/protocol/version/channels/regions；多余运营字段可后续补。

### /api/map/players

根据当前账号的公开位置返回 spots，不再固定空数组。

## 六、断线和重连

leave(session) 顺序：

1. 从 Channel.members 删除。
2. 广播 roster.del。
3. 释放 NPC/采集/战斗锁。
4. 更新频道人数。
5. 标记连接关闭。
6. 频道空 60 秒后移除。

重连：

- 新连接分配新 id。
- 同账号旧连接被替换，防止同一角色出现两次。
- 客户端 REST 存档仍以 rev 为准；presence 不写回存档。

## 七、代码改造文件

### 新增 server/lib/channels.mjs

实现 ChannelManager、频道容量、广播、人数统计。

### 重写 server/lib/channel.mjs

连接只负责：

- 鉴权和解析 URL。
- 创建 PlayerSession。
- 把消息交给 ChannelManager。
- onclose 调用 leave。

### 修改 server/lib/handlers.mjs

M1 保留：

- join、arrived、place、s、info、chat、toggles、pc、errand、mv、door。
- dig 暂时继续用现有单人占位，M2 再共享世界状态。

### 修改 server/server.mjs

- ctx 增加 channels。
- onOpen/onClose 接 ChannelManager。
- /api/stats 和 /api/channels 读取真实计数。
- presence/line 连接也注册到管理器，避免成为无状态黑洞。

### 修改 server/lib/websocket.mjs

增加：

- 单帧上限，例如 64KB。
- 每秒消息数限制。
- 非法 UTF-8/JSON 直接关闭。
- close 只触发一次。
- 背压：socket.bufferedAmount 过大时断开慢连接。

## 八、双人自动验收

新增 _probe/m1_test.mjs，创建两个临时账号和两个角色，用真实 WebSocket 连接：

1. A 连接并 join。
2. B 连接并 join。
3. B 的 welcome.roster 包含 A。
4. A 收到 roster.add B。
5. A 发 s，B 收到 id=A 的 s，坐标一致。
6. A 发 info，B 收到 roster.upd，外观一致。
7. A 发 chat，A/B 都收到同一条。
8. B 发 place，A 不再收到 B 的移动；回到同地图后重新可见。
9. B 断开，A 收到 roster.del B。
10. B 重连，频道里没有重复 B。

最后清理临时账号和测试存档，不触碰 test1/EEE。

## 九、浏览器验收

用两个独立浏览器配置：

- A、B 使用不同账号。
- 同进 world:kanto 频道 1。
- 互相移动、换装、放出宝可梦。
- A 进房间，B 的地图里 A 消失。
- A 返回，B 重新看到 A。
- A 关闭浏览器，B 收到离开。
- A 重连，只有一个 A。

验收截图和原始 WS 日志保存到 docs/m1-evidence/。

## 十、M1 完成标准

- 双人 presence/chat/移动/换装/跨地图/重连全部通过。
- roster 不重复、不残留。
- /api/channels 和 /api/stats 与真实人数一致。
- 无 no pong、无 no welcome、无重复 join 提示。
- 自动化测试全过，人工双浏览器截图确认。

达到这些条件后再进入 M2，把任务、采集、商店和世界事件改为共享权威状态。

## 实现结果（当前工作区）

已完成代码：

- 新增 server/lib/channels.mjs：频道容量、玩家 id、roster、移动、聊天、跨地图、离开和人数统计。
- channel.mjs 接入 ChannelManager，断线自动离开。
- handlers.mjs 接入 join/arrived/place/s/info/chat。
- api.mjs 的 stats/channels 改为真实人数。
- store.mjs 支持 DATA_DIR，测试服使用独立数据目录。
- transport.js/patch.js 增加 ?online=1；默认 solo 不变。
- 新增 _probe/m1_test.mjs 和 _probe/online_mode_test.mjs。

验证结果：

- M1 两条真实 WebSocket：10/10。
- 原有单机回归：31/31，page errors: none。
- online=1：startAs=online、原生 WebSocket、不加载本地回环层。
- 测试数据使用临时 DATA_DIR，结束后删除。

尚未覆盖：两台带 ROM 的真实浏览器同时进世界的视觉验收；本轮验证的是实际网络协议和客户端开关。