# 多人服大量出现日历

多人入口（?online=1）的活动板读取服务端 DATA_DIR 下的 events.json；如果没设置 DATA_DIR，目录就是项目的 data。默认没有活动，也不会改动你的单机模式。

## 配置示例

在服务器项目根目录运行以下命令。它生成等待审核的样例文件，不覆盖正在用的日历：

~~~powershell
$dataDir = if ($env:DATA_DIR) { $env:DATA_DIR } else { 'data' }
$now = [DateTimeOffset]::UtcNow
@([ordered]@{
  id = 'pidgey-flight'
  title = '波波大量出现'
  text = '在波波原本的栖息地更容易遇见它'
  kind = 'outbreak'
  species = 16
  mult = 3
  starts = $now.ToUnixTimeMilliseconds()
  ends = $now.AddHours(2).ToUnixTimeMilliseconds()
}) | ConvertTo-Json -AsArray | Set-Content -Encoding utf8 (Join-Path $dataDir 'events.example.json')
~~~

审核后，把样例内容并入 events.json。已有日历时保留原活动条目，避免用示例覆盖。写入完整文件后，下次活动板刷新就会读取，无需重启服务端。如果游戏页已经打开，也可以刷新页面重新读取。

- 当前只支持 kind=outbreak。species 是图鉴全国编号，必须有自然栖息点；16 是波波。
- mult 表示原生普通多人生态的出现倍率，范围大于 1、至多 5；不会自动发奖励或改写角色存档。实验服的固定出生点不按倍率增殖。
- starts / ends 可用毫秒时间戳或带时区的 ISO 时间，单场最长 14 天。
- 同一物种的时间窗不得重叠，每个 id 唯一。格式错误时日历整批不发布，服务端日志会记录原因。
- 可读取 GET /api/events?mode=online 查看配置是否生效；默认 GET /api/events 的活动列表为空。

普通多人频道由原生客户端生态应用倍率。另可通过 [野怪实验频道](wild-lab.md) 配置绑定此日历的服务端共享出生点；不会自动接管普通频道或单机生态。