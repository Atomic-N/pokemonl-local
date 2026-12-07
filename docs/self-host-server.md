# pokem.onl 自托管服务端实施方案

目标：同一套代码支持三种玩法：

1. 本机单人：页面内本地裁决，适合断网。
2. 局域网多人：一台电脑开服，同一 Wi-Fi 的朋友进入。
3. 公网多人：域名 + HTTPS/WSS，朋友从外网进入。

## 一、先明确当前代码的位置

当前项目不是多人服务端，而是“单机版 + 本地存档服务”：

- site/__local/unlock.js：在玩家自己的浏览器里裁决任务、商店、采集等。
- server/lib/channel.mjs：每个 WebSocket 独立，welcome 的 roster 为空。
- server/lib/handlers.mjs：聊天只回给发送者，没有广播；交易、对战、队伍等是占位。
- server/lib/store.mjs：JSON 存档，适合单人，不适合作为多人事务数据库。

所以“开服给别人玩”需要新增一个真正权威的服务端，而不是继续堆客户端 unlock.js。

## 二、总体架构

~~~text
浏览器 A ─┐
浏览器 B ─┼─ HTTPS / WSS ─ Gateway ─ Channel Manager ─ World Loop
浏览器 C ─┘                    │              │
                              ├─ REST API     ├─ presence / movement / chat
                              ├─ static site  ├─ quests / economy / battles
                              └─ assets       └─ events / social
                                               │
                                         SQLite / PostgreSQL
                                               │
                                     saves / ledger / world state
~~~

原则：

- 客户端负责渲染、动画、输入、地图显示。
- 服务端负责金钱、物品、宝可梦、任务进度、战斗 RNG、交易、排名、活动时间。
- 所有“获得物品/宝可梦/金钱”都走服务端 ledger，带幂等 id，防止重复发放。
- 客户端发来的 rev、位置、价格、任务完成声明只作为请求，必须由服务端校验。

## 三、目录和模块

~~~text
server/
  server.mjs                  HTTP + WebSocket 入口
  config.mjs                  HOST/PORT/PUBLIC_URL/DATABASE_URL
  lib/
    websocket.mjs             保留并加强限制
    channels.mjs              频道注册、广播、断线清理
    presence.mjs              roster、移动、状态、可见性
    persistence.mjs           SQLite/PostgreSQL、事务、迁移
    ledger.mjs                幂等收支账本
    auth.mjs                  scrypt/argon2、token、权限
    validate.mjs              每个消息的数据校验与限流
    world/
      instances.mjs           world:kanto:0、房间、事件频道
      dig.mjs                 采集点、冷却、产出
      quests.mjs              史诗/支线/主线状态机
      factions.mjs            7 势力任务和晋升
      economy.mjs             商店、收集家、摆摊、住房
      farm.mjs                农场和生长时间
      care.mjs                培育屋
      work.mjs                工坊/秘密基地
      wilds.mjs               普通/事件野生、Titan、Outbreak、Roamer
      rifts.mjs               Rift 开启、战斗、结束
      raids.mjs               Raid/Boss 实例
      battles.mjs             NPC 对战、PvP、战斗结算
      tower.mjs               对战塔 nf
      tourneys.mjs            报名、轮次、排名、奖励
      duty.mjs                巡逻与 Dispatch
      social.mjs              好友、队伍、公会、聊天、邮件
      trades.mjs              双人确认、锁定、原子交换
shared/
  content/                    从当前构建提取的唯一定义源
    quests.js
    factions.js
    items.js
    shops.js
    spawns.js
    events.js
    maps.js
client/
  site/__local/offline.js     只在本机单人模式启用
  site/__local/online.js      连接玩家填写的服务器
~~~

shared/content 只提取一次，后续客户端和服务端共用，避免两边任务和奖励不一致。

## 四、协议实现顺序

WebSocket 继续使用：

WS /ws?region=...&n=...&c=...
Subprotocol: pmp, key.TOKEN

### 第 1 层：多人基础

| 客户端消息 | 服务端动作 | 广播/回包 |
|---|---|---|
| join | 鉴权、载入角色、加入频道 | welcome + roster |
| state / s / arrived | 校验坐标和速度，更新 presence | 给其他玩家广播 |
| chat | 长度/频率/权限检查 | 全频道 chat |
| ping | 活跃心跳 | pong |
| toggles | 保存设置 | toggles |
| pc / errand | 校验并写任务状态 | pc / errand / settled |
| 断开 | 保存、移除占用、释放锁 | 给其他玩家广播离开 |

这一阶段完成的标志：两个浏览器进同一频道，能互相看到位置、外观、聊天和离线状态。

### 第 2 层：单机内容改为服务端权威

- dig：地图 + 采集点共享冷却、产出、ledger。
- quest：读取共享定义，处理 start/step/choose/gather/class/wear/deed。
- faction：按真实任务定义推进，不再只加分数。
- mart：店铺库存、价格、金钱事务。
- care：寄养、取回、蛋、费用。
- farm：地块、种植时间、采摘权限。
- home/work/sbase：租约、布局、工坊、基地。
- wardrobe/collector/corner：物品消耗和结算。

### 第 3 层：世界事件与战斗

- wilds：K.wilds.receive 的事件列表由服务端生成。
- Titan/Outbreak/Roamer/Rift：按地图和时间调度，状态持久化。
- Raid/Boss：独立实例、参与列表、战斗锁定、奖励幂等。
- NPC 训练家：频道占用、挑战状态、结算、重复挑战规则。
- nf：对战塔楼层、阵容、胜场、奖励。
- tour/tourney：报名、对阵、轮次、排名、结算。

### 第 4 层：多人经济社交

- trade：双方报价、锁定、确认、事务交换、取消回滚。
- duel/pvp：匹配、规则、战斗频道、结果。
- party：邀请、队员、共享任务、传送。
- guild/friends/chat/mail：持久化关系与消息。
- gym/shift：排班、代班、收益。
- duty：Dispatch 事件与参与人。
- stalls：摆摊、库存、购买、税费、到期。

## 五、数据库表

最少需要：

- accounts、characters、sessions
- saves、save_revisions
- channel_members、presence_snapshots
- quest_states、faction_states
- inventories、mons、money_ledger
- world_objects、dig_cooldowns、farm_plots
- event_instances、event_participants
- battle_instances、battle_results
- trades、trade_items
- parties、party_members、guilds、guild_members
- stalls、stall_items、market_orders
- chat_messages、mail
- audit_log、rate_limits

关键约束：

- money_ledger.id 唯一，重复消息直接返回旧结果。
- trade 必须在一个数据库事务内完成。
- 宝可梦 uid 全局唯一，交易前后所有权可追溯。
- 存档 rev 单调递增；断线重连不能回滚到旧 rev。

## 六、三种部署方式

### 本机单人

继续使用当前本地模式，浏览器可离线运行；不需要开放端口。

### 局域网

~~~powershell
cd E:\AI\pokemonl离线版制作
$env:HOST="0.0.0.0"
$env:PORT="8420"
node server\server.mjs
~~~

查看本机局域网 IP：

~~~powershell
ipconfig
~~~

朋友打开：

~~~text
http://服务器局域网IP:8420
~~~

Windows 防火墙只放行 8420/TCP，并仅在“专用网络”启用。

### 公网

推荐：

~~~text
玩家 → https://pokemon.example.com → Caddy/Nginx → 127.0.0.1:8420
~~~

要求：

- 域名 DNS 指向服务器。
- Caddy/Nginx 同时代理 HTTP 和 WebSocket Upgrade。
- 使用 HTTPS/WSS。
- 设置 PUBLIC_URL，不用 127.0.0.1 作为客户端地址。
- 密码改为 scrypt/argon2，token 只存 hash。
- 注册、登录、聊天、交易按 IP/账号限流。
- 定期备份数据库和素材目录。
- 配置日志轮转、磁盘告警、进程守护。

## 七、验收顺序

1. 协议矩阵：每个客户端 send 类型都有服务端 handler 和测试。
2. 双人测试：位置、聊天、外观、断线、重连。
3. 任务测试：每个史诗/支线/主线/阵营定义从 start 到 finish。
4. 经济测试：买、卖、交易、摆摊，余额与物品守恒。
5. 战斗测试：NPC、野生、Raid、Boss、PvP、塔、锦标赛。
6. 故障测试：断网、重复包、旧 rev、恶意坐标、重复领奖。
7. 性能测试：至少 20 个模拟客户端移动和聊天。
8. 真机测试：本机、局域网两台设备、公网两台设备。

## 八、推荐落地里程碑

### M0：盘点与协议冻结

产出 docs/protocol-matrix.md、docs/online-gap.md、共享 content 清单。

### M1：真正多人基础服

频道管理、双向 presence、聊天、存档、断线重连。

### M2：内容权威化

任务、商店、采集、培育、农场、住房、工坊。实装与验收见 [M2–M4 进度](m2-m4-progress.md)。

### M3：世界与战斗事件

Titan/Outbreak/Roamer/Rift/Raid/Boss/nf/tourney。

### M4：社交与经济

trade/party/guild/duty/gym/stalls。

### M5：公网运行

HTTPS/WSS、数据库、限流、备份、监控、管理后台。

关键：M1 先做到两名真实玩家能见面，再逐层补内容；不要先写几百个互不相通的占位回包。