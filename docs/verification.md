# 真实浏览器验收记录

日期：2026-12-04
环境：Windows 本机 Chrome 158，硬件 GPU，非 headless；独立测试角色 verifytest / Verify（复制用户存档，未改动 test1/EEE）。

## 1. 进入世界与频道稳定性

- 日志：`real_verify.log`
- 结果：
  - `place: world:kanto`
  - `status: online`、`joined: true`、`inChannel: true`
  - `ws: true` 且为本地回环 socket（`localWs: true`）
  - 连续观察约 90 秒：无 `channel closed`、无 `no pong`、无重复“加入”
  - 页面错误：0

## 2. 真实采集

- 日志：`real_chop.log`
- 在 world:kanto 扫描到 14523 个树木候选，选中 `w48538-552`
- `wr.local.chop()` 返回该采集点，6 秒后：
  - 背包原木 `0 → 1`
  - 采集结束，`job: null`
  - 频道仍为 `online / joined / inChannel`

## 3. 存档迁移与 token 轮换

- 使用独立账号验证：
  - 注册 → 保存 → 重新登录（token 已变化）→ 读取同一 rev
  - 旧 token 目录按角色 id 迁移到 `data/saves/<账号id>/<角色id>/`
  - 迁移生成 `data/backups/save-migration-...`
  - 第二次重启不再重复备份

## 4. 自动回归

`node _probe\suite.mjs` → 31/31：
inChannel、wildsDue、31 史诗、采集产出、50 次连续卖出、商店买卖、化石/基地/工坊/阵营/衣柜、selfTest 只读、多人降级。

## 5. 仍需真机覆盖

- 商店面板实际点击买卖（协议层已覆盖）
- 培育屋 / 料理 / 树果 / 游戏厅 / 收集品面板
- 长时间（30 分钟以上）游玩与多地图切换
- 多人玩法按设计降级，不在验收范围