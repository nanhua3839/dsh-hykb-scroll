# 快爆Pro账号 · 多端同步契约（v2，冻结）

> v1 的「整份快照 push/pull」已被 v2 取代：用户要求**自动双向同步 + 主备租约 + 手机扫码登录**。
> 决策记录：① 只同步配置/人设/凭据，另加已读去重与当日额度（租约要求）；② 允许改 nanhua-api，纯新增端点 + `nh_` 集合；③ 只有快爆上云（含凭据），AI Key / 中转站密钥永不上云；④ 扫码 = 手机相机扫 → 云函数伺服的确认页；⑤ 双向自动，字段级后写覆盖。
> **v2.1（降频，2026-11-21）**：⑤⑥ 的节奏改成「每 30 分钟一次合并同步」，⑥ 租约 TTL 90s → 40 分钟。
> 原因不是设计偏好，是资源点：state 轮询 + 30s 租约心跳 = 一天 1.15 万次调用 ≈ 0.042 点/次 ≈ 500 点/天，
> 体验版的 3000 点 6 天烧光，额度用尽后整个环境停服（所有路由回 410）。合并端点后一次请求做完推/拉/租约。

## 0. 面向用户的承诺（验收口径）

- 两台机器同登一个「快爆Pro账号」：A 改任意设置项，B 在**下一轮同步（≤30 分钟）**内自动跟随；B 改也一样。
  想立刻生效就点「立即同步」，那个不节流。
- 两台都开着：只有一台真正跑（回帖 / 刷帖），另一台界面显示「待命 · 主设备在跑」；主设备 **40 分钟**内不再同步，
  备机才自动接管并开跑（TTL 必须大于轮询间隔，否则两次轮询之间租约就过期、两边来回抢）。
- 登录支持：用户名+密码，或手机扫插件显示的二维码 → 手机浏览器打开确认页 → 登录后点确认 → 插件自动登录。

## 1. 云侧（`3839lsp模块/backend/functions/nanhua-api/index.js`）

基址 `https://nanhua-7gd6q2h3cb2db2cb.service.tcloudbase.com/nanhua-api`，lastSegment 路由，令牌沿用 `makeToken/verifyToken`。

### 1.1 字段级 KV（`nh_plugin_state`，每 username 一条）

```
GET  /plugin/state?since=<ms>      (Bearer) → {ok:true, now:<ms>, kv:[ {p, v, t} ]}
    · 只回 t > since 的键；since=0（或缺省）回全部
POST /plugin/state                 (Bearer) {kv:[ {p, v, t} ]} → {ok:true, now:<ms>, applied:<n>}
    · 逐键合并：库里没有该键，或 t > 库里 t → 覆盖；否则忽略（不报错）
    · 合并后整份 kv 的 JSON 长度 >512KB → 400「数据过大」；kv 缺失/不可解析 → 400「参数不合法」
    · p 是 §2 的路径字符串（带点），但**存成条目数组**：CloudBase NoSQL 会把带点的字段名
      展开成嵌套对象（{"cfg.a.b": …} → {cfg:{a:{b:…}}}），所以路径绝不能当文档字段名用
```

```
nh_plugin_state(username, schema_version, kv:[{p,v,t}], lease_owner, lease_device, lease_name, lease_until, updated_at)
    · 租约存成**顶层标量** lease_* 而不是嵌套对象：NoSQL 适配器会把嵌套对象展开成 $set 点路径，
      旧值恰为 null 时 "lease.device" 会写失败（Cannot create field 'device' in element {lease: null}）
```

### 1.2 主备租约（同一文档的 `lease` 字段）

```
POST /plugin/lease (Bearer) {action:'claim'|'renew'|'release', deviceId, deviceName} 
  → {ok:true, mine:bool, holder:{deviceId, deviceName, until}|null, ttl:2400000}
  · claim/renew 成功条件：无 lease / until 已过期 / holder.deviceId === deviceId
  · 成功 → lease={owner:<username>, device:deviceId, deviceName, until: now+PLUGIN_LEASE_TTL}
  · release：holder 是自己 → 清空 lease，返回 mine:false
  · 抢不到时 mine:false，holder 原样回传（界面显示「另一台在跑」）
  · TTL = 40 分钟（`PLUGIN_LEASE_TTL`），必须明显大于插件 30 分钟的同步间隔
```

### 1.3 扫码登录（`nh_plugin_codes`）

```
POST /plugin/qr/start              (无鉴权) {deviceName} → {ok:true, code, expiresAt, url}
    · code = 32 位 hex，单次有效，TTL 300s；url = <基址>/plugin/link?code=<code>
GET  /plugin/qr/poll?code=<code>   (无鉴权) → {ok:true, status:'waiting'|'ok'|'expired'|'invalid', token?, username?}
    · status=ok 时回 token（沿用 makeToken(username)），并把该 code 标记已用（再次轮询回 expired/invalid）
GET  /plugin/link?code=<code>      (无鉴权) → HTML 确认页：说明 + 账号/密码输入 + 确认按钮 → POST /plugin/qr/confirm
POST /plugin/qr/confirm            (无鉴权) {code, username, password} → {ok:true} / {ok:false, error}
    · 校验账号密码（同 /login 的 hash 校验）；已封禁账号直接拒绝
```

### 1.4 合并同步（v2.1，插件定时轮唯一调用的端点）

```
POST /plugin/sync (Bearer)
  { since:<ms>, kv?:[ {p,v,t} ], deviceId, deviceName, role:'primary'|'secondary'|'off' }
  → { ok:true, now:<ms>, kv:[ {p,v,t} ], applied:<n>, mine:bool, holder:{...}|null, ttl:2400000 }
    · 一次请求做完三件事：逐键合并 kv（规则同 1.1 POST）、按 1.2 规则续/抢租约、回 t > since 的键
    · role='off' → 只同步不抢租约；自己握着的先放掉
    · 不带 deviceId → 只读租约，不改
    · kv 与租约在同一份文档里，所以只有**一次** update（1.1 POST + 1.2 POST 各一次，合并省掉一半）
    · 自己刚推上去的键会回显一次，客户端据此把 since 推到最新，下一轮不再重复下发
    · 合并后整份 kv 的 JSON 长度 >512KB → 400「数据过大」
```

> 为什么要有这个端点：state 轮询 + 30s 租约心跳是两次调用、两次读库，一天 1.15 万次。
> 合成一条、30 分钟一轮之后约 **48 次/天**，体验版的 3000 点不再是瓶颈。
>
> **错误码**：网关层（`Server: tcbgw`）不返回业务错误码，停服时是 `410 Gone` + 空 body + `Content-Length: 0`，
> 没有任何专门的字段可读。云侧真正对应的参数在管理接口：`DescribeFunction.AvailableStatus = "InsufficientBalance"`。
> 插件没有腾讯云凭据，所以按状态码映射：`410 → 资源用尽 · 云端已停服（HTTP 410）`（`cloud.mjs` 的 `explainStatus()`），
> 401/403/429/5xx 各有对应说法，没见过的码保持「云端返回 N」不猜。

## 2. 字段路径表（载荷路径 ↔ 本地文件）

| path | 本地 | 形态 |
|---|---|---|
| `cfg.<dotted>` | `~/.dsh/hykb-scroll.config.json` 的叶子（数组整体一个值，对象递归到叶子） | 任意 JSON |
| `persona.<id>.meta` | `config.profiles.personas[i]` 的 label/name/ownerTitle/style | 对象 |
| `persona.<id>.notes` | `~/.hykb-ai/personas/<id>.md` | 字符串 |
| `acct.<uid>.meta` | `config.profiles.accounts[i]` 的 label/lastPersona | 对象 |
| `acct.<uid>.cred` | `~/.hykb-ai/accounts/<uid>/credentials.json` | 对象（含 Pauth） |
| `meta.ptr` | `~/.hykb-ai/active-account` + `config.profiles.activePersona` | `{account,persona}` |
| `seen.<uid>` | `accounts/<uid>/seen.json` | 整份 blob |
| `ledger.<uid>` | `accounts/<uid>/traffic-ledger.json` | 整份 blob |

**永不进同步**：`ai-key`、`judge-key`、`relay-keys.json`、`maskword-key`、`said.jsonl`、`browsed.jsonl`、`fans.json`、`posts.json`、`audit.jsonl`、`activity.jsonl`、`~/.dsh/hykb-work/*`。
`seen`/`ledger` 用整份 blob 的理由：租约保证同一时刻只有一个写者，standby 只会读，所以文件级后写覆盖即正确。

## 3. 插件服务端（`dsh-hykb-scroll/lib/index.js` + `tools/lib/cloud.mjs`）

本地 API：

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/dsh-hykb/api/cloud` | — | `{ok:true, account, sync:{lastSyncAt, lastPushAt, lastPullAt, pending, error}, lease:{mine, holderName, until}, cloud:{baseUrl, schemaVersion}}` |
| POST | `/dsh-hykb/api/cloud/auth` | `{action:'login'\|'register', username, password}` | `{ok:true, account}` |
| POST | `/dsh-hykb/api/cloud/logout` | `{}` | `{ok:true, account}`（登出同时 release 租约、停同步） |
| POST | `/dsh-hykb/api/cloud/qr/start` | `{}` | `{ok:true, code, expiresAt, url, qrDataUrl}`（`qrcode` 包现成依赖，服务端生成 PNG data URL） |
| POST | `/dsh-hykb/api/cloud/qr/poll` | `{code}` | `{ok:true, status, account?}`（ok 时服务端已落令牌） |
| POST | `/dsh-hykb/api/cloud/sync` | `{direction:'push'\|'pull'}` | `{ok:true, summary}`（手动立即同步，仍保留） |
| GET | `/dsh-hykb/api/cloud/backup` | — | `{ok:true, loggedIn, backups:[{id,name,at,byName,bytes}]}`（本地缓存，不发网络请求） |
| POST | `/dsh-hykb/api/cloud/backup/save` | `{name?}` | `{ok:true, backup:{id,name}, backups}`（上传当前方案；超 8 份 / 超 200KB 回 400） |
| POST | `/dsh-hykb/api/cloud/backup/refresh` | `{}` | `{ok:true, backups}`（读 `GET /plugin/state?since=0`，只收 `backup.*` / `sys.offline`，不动本机配置） |
| POST | `/dsh-hykb/api/cloud/backup/apply` | `{id}` | `{ok:true, name, applied, summary, backups}`（覆盖本机设置 / 人设，然后立刻对一次账） |
| POST | `/dsh-hykb/api/cloud/backup/delete` | `{id}` | `{ok:true, backups}`（写墓碑） |
| POST | `/dsh-hykb/api/cloud/offline` | `{scope:'device'\|'both'}` | `{ok:true, scope, note, account, sync, lease, device}`（本机转 off；both 另写 `sys.offline`） |

后台循环（**浏览器关掉也照跑**）：
- 同步 + 租约：每 **30 分钟** 一次 `syncRound()` —— 一次 `POST /plugin/sync` 同时做完「本地快照 diff 推上去 /
  `since` 拉远端并应用 / 续抢租约」。只有拿到租约才允许 sched（回帖监听 / 刷帖时钟）运行；失去租约 → 先 stop 再待命，运行日志记一条切换。
- 只有一个定时器。原来那条 30 秒的租约心跳已去掉（租约随合并同步走），`heartbeat()` 只剩「改角色 / 退出登录」手动触发。
- 「立即同步」不节流：`POST /dsh-hykb/api/cloud/sync {direction:'push'}` 直接跑一次同一个 `reconcile()`。
- 备机手动操作（`/dsh-hykb/api/listen`、`/browse` 的 run、`/followback` 的 run）一律拒绝：`{ok:false, error:'这台在待命，主设备正在跑（切主备请等 40 分钟）'}`。

## 4. 客户端（`dsh-hykb-scroll/lib/client.js`）

账号条（整页第一块）—— v4 起是「账号 · 云同步 · 云备份」一个可展开区域，细节见 §7：
- 未登录（默认展开）：标题 **快爆Pro账号 · 未登录** / 优势文案（云端同步 + 云备份：设置、人设、AI 线路与快爆登录态，换台电脑登录一次就全回来）/ 小字 **此账号与快爆官方无关**。
  展开后账号段给 **[注册]** **[登录]**；两种方式并列成 tab：**密码登录/注册** 与 **手机扫码登录**（二维码 + 倒计时 + 「等待手机确认…」）。
- 已登录（默认收起）：一行摘要 = 用户名 + 两个 pill（同步状态：同步中/刚刚同步/N 分钟前/失败；主备：**主机 · 本机在跑** / **待命 · 另一台在跑** / **已关闭 · 只同步**）+ 右侧 **[管理账号与云]**。
  展开后分三段：账号（退出登录）、云同步（本机角色三选一 / 立即同步 / 状态说明）、云备份（上传方案 / 清单 / 下载方案 / 删除）。
- 视觉只用 `--dsw-alias-*` 与既有刻度（`tests/ui-tokens.test.mjs` 白名单内）。
## 5. v3 追加：主机 / 副机 / 关闭（用户手动指定哪台跑）

**目标**：用户能明确指定哪台优先跑；主机没断时副机只待命；主机断了（90s 租约过期）副机接管；不想参与的那台可以彻底**关闭**（只同步）。

### 5.0 两台机器登录同一个账号，到底会不会回两次？

不会"同时"回，但不是零风险的硬保证，得说清楚：

- **只有持租约的那台会动手**：监听/回帖时钟（`sched`）只在 `lease.mine` 时才 `start`；一旦心跳发现租约在别人手里，先 `sched.stop()` 再转待命；待命机的 `browse.enabled` / `listen.enabled` 在读取时被强制置 false（`syncGatedConfig`）。
- **待命机的手动触发一律 409**：`/listen`、`/browse`、`/followback` 的 run 在非持租约机器上直接拒绝（`standbyReject`）。
- **残余窗口**：租约心跳 30s 一次、TTL 90s。交接那一刻，旧持有方最多可能在**下一次心跳前（≤30s）**还在跑自己的一个 tick；断网的持有方不会主动放弃。这段时间只有内容去重（`dedupe`，seen/ledger 每 10s 云同步）兜底，所以"同一条帖子回两遍"在交接窗口里理论上可能。
- **因此**：想彻底消除风险就别让第二台参与运行 —— 选「关闭」（见 5.1）。想用两台做高可用就选「副机」，接受上面那个 ≤30s 的窗口。

### 5.1 三种角色

- 设备身份：`~/.hykb-ai/plugin-device.json` = `{ id, name, role, createdAt, offAckAt }`，`role` ∈ `"primary"`（主机）/ `"secondary"`（副机）/ `"off"`（关闭），默认 **`secondary`**。
  `createdAt` = 这台机器开始用插件的时刻；`offAckAt` = 已经消费过的 `sys.offline` 标记时间（见 §6.3）。
- `off` 的行为：**不发 claim**（心跳里直接返回），若正持有则先 `release`，然后转待命；云同步照常，运行相关的自动动作全停。云侧不需要认识 `off`（它只会收到 `release`）。
  - 为什么不是 `primary`：两态互斥且「取消副机」只能落成另一态，默认 `primary` 会让一台**没选过角色**的机器悄悄拿到抢占权，把正在跑的那台顶下来（云侧 §5.4 只拦「两台都 primary」，拦不住「一台 primary 对一台 secondary/空」）。缺省副机后，没选过角色的机器只待命，主机断了才接管（§5.1 仍然成立）。
  - 「取消副机」不等于「我要跑」：只有用户显式点「主机」才写 `primary`，且客户端切换前确认。
- `POST /plugin/lease` 增参 `role`，云侧把 `lease_role` 一起存；响应 `holder` 增加 `role` 字段。
- 抢占规则（云侧）：
  1. 无有效租约 / 已过期 → 谁抢到算谁的；
  2. 持有者是本机 → 续租；
  3. 持有者是别人：**请求方 role=primary 且持有者 role≠primary → 抢占**（对方下次心跳转待命）；否则拒绝并回传 holder。
  4. 两台都是 primary → 不互相抢占，先到先得（避免来回抢）。
- 本地新增 **`POST /dsh-hykb/api/cloud/role`** `{role}` → 存本地设备角色 + 立刻心跳一次（抢占即时生效）→ 回 `{ok:true, account, sync, lease, device}`。
- `GET /dsh-hykb/api/cloud` 增字段 `device: {id, name, role}`。
- `/cloud/role` 接受 `primary` / `secondary` / `off` 三值。
- 客户端：账号条（已登录）加一行「本机角色」三选一（主机 / 副机 / 关闭），切换即调 `/cloud/role`；切「主机」和「关闭」前都要二次确认（不会自动改）。状态 pill 文案：`主机 · 本机在跑` / `主机 · 等另一台停下`（本机是 primary 但被占）/ `接管中 · 本机在跑`（本机是副机却在跑）/ `待命 · 主机在跑（<名字>）` / `待命 · 副机在跑（<名字>）` / `已关闭 · 只同步`。角色行下面再跟一行随状态变的说明，讲清当前状态意味着什么。

## 6. v4 追加：云备份（方案）

**目标**：用户要的是「把当前这套设置存到云端，换台机器登录同一个账号后自己决定要不要下载回来」，
同时它也是一份**备份**（改坏了能退回去）。

### 6.0 为什么不新开一个云端点

云函数的代码不在本仓库（`3839lsp模块/backend/functions/nanhua-api/index.js`），加端点就要发版、要碰生产。
而 `nh_plugin_state` 本来就是「路径 → 值」的 KV，**现有端点就能存任意路径**，所以方案直接住在同一份文档里：

```
POST /plugin/state  { kv:[ { p:'backup.<id>', v:{ n,a,d,dn,b,z }, t:<at> } ] }
GET  /plugin/state?since=0  → 同一个 kv 数组（客户端只挑 backup.* / sys.*）
```

- `backup.<id>` 的值是**压缩后的整份快照**：`{ n:名字, a:时间, d:设备id, dn:设备名, b:原文字节数, z:gzip+base64(JSON) }`。
- 为什么压缩：kv 与租约同一个文档、整份 JSON 上限 512KB；配置 + 人设不压缩时几十 KB，压完通常只占几 KB。
- 为什么删除要写墓碑：云侧合并规则只有「t 大者覆盖」，**没有删除**；所以删除 = 写 `{deleted:true, at}` 覆盖旧值。
- 单份上限 200KB（按**上云后的条目体积**算，gzip + base64 之后），所有方案合计上限 380KB（给实时同步的 KV 留余量），最多 8 份；
  超出在客户端直接拒绝，不会悄悄截断。
- 谁上传：`pushKv()`（`POST /plugin/state`），不碰租约、不改 `syncRound` 的基线。
- 谁看到：另一台下一轮合并同步会收到 `backup.*` 条目 → `ingestAux()` 收进本地缓存 `~/.hykb-ai/cloud-backups.json`。

### 6.1 载荷内容

`backupPayload()` = `snapshot()` 去掉三类：

| 去掉的 | 理由 |
|---|---|
| `seen.*` / `ledger.*` | 又大又只对本机有意义（去重 / 当日额度） |
| `acct.*.cred` | 快爆登录态：换机器本来就该重新扫码 |
| 密钥文件 | 本来就不在 snapshot 里（`ai-key` / `judge-key` / `relay-keys.json` / `maskword-key` 都是独立文件） |

### 6.2 下载（应用）

`backupApply(id)`：`applyKV(payload.kv)` —— 只写配置叶子、人设、账号备注、`meta.ptr`，
本地密钥与没被点到的内容一个字节都不动。下载后宿主把 `cloudEngine.baseline` 设成**覆盖之前**的快照，
这样恢复出来的差异会作为「本机改动」在下一次对账里推上去，而不是被首次同步的「云端为准」逻辑又盖回来。

### 6.3 下线（副机确认的落地）

`POST /dsh-hykb/api/cloud/offline {scope}`：

- `scope=device`：本机 `role=off` + 心跳（关掉时先 `release` 租约）。
- `scope=both`：同上，再 `POST /plugin/state` 写一条 `sys.offline = { at, by, byName, scope:'all' }`。
- 对端在合并同步的 `round.offline` 里读到标记 → `cloudEngine.honorOffline()`：
  **只认 `at > max(offAckAt, createdAt)` 的标记**（新装的机器不会被历史标记关掉），生效后写 `offAckAt=at`
  （同一个标记只生效一次），本机转 `off` 并释放租约。

## 7. v4 追加：客户端交互（账号 · 云同步 · 云备份 合成一块）

顶部那块是**一个可展开的区域**：

| 状态 | 收起时 | 展开后 |
|---|---|---|
| 未登录 | 标题「快爆Pro账号 · 未登录」+ 优势文案 + [展开] | 账号（注册 / 登录 / 扫码）、云同步（未登录提示）、云备份（未登录提示） |
| 已登录 | 账号名 + 同步 pill + 主备 pill + [管理账号与云] | 账号（退出登录）、云同步（本机角色三选一 / 立即同步 / 状态说明）、云备份（上传方案 / 清单 / 下载 / 删除） |

副机确认（`isSecondary` = 已登录且 `device.role === 'secondary'`）：

- 任意开关改动（`Sw` 组件）与模式卡（除「先关着」）→ `askSwitch`：
  「已开启云同步功能，当前改动是否需进行同步？」[不同步] [同步]。
  「同步」= 存盘 + `POST /cloud/sync {direction:'push'}`；「不同步」= 只存本机。
- 「先关着」/ 云同步里的「关闭」→ `askOffline`：
  「已开启云同步功能，双设备启用时无需关闭。请问是否关闭？」[下线该设备] [下线双端设备]。
- 弹窗是自绘的（`AskDialog`），点遮罩 / Esc = 取消；主机与未登录不弹。

## 8. v5 追加：独立运行（云端连不上时主机不停机）

**目标**：云端连不上时，本机不能陪着停机 —— 回帖 / 刷帖是本机在干活。
独立运行 = **不等租约、照常跑**，但**云同步一轮都不少**（每轮照常探一次，用来发现恢复），
**登录态与云同步功能一个字节都不动**（令牌只有 `/cloud/logout` 能清）。

### 8.0 为什么要有第三条路

原来是两条：登录后只有持租约的那台跑（`running() = !loggedIn() || mine`）。云端连不上时
拿不到租约 → 待命的那台一直待命，等于陪着云端一起停摆。独立运行是第三条：
`running() = !loggedIn() || mine || standalone.on`。

### 8.1 设备文件（`~/.hykb-ai/plugin-device.json` 追加两键，其余原样）

```
standalone: { on:boolean, since:number, reason:'auto'|'manual' }   // 缺省 on:false
conflict:   { pending:boolean, at:number, localCount:number, remoteCount:number, pendingKv:{} }
```

- 落在设备文件而不是内存：重启 / 换进程之后「我在独立运行」这件事必须还记得住。
- `role`（主机 / 副机 / 关闭）与独立运行**正交**：独立运行不改 `role` 一个字节。
- pendingKv 形如 path -> {v, t}，是「钉住的本地改动」，只在 /cloud/conflict 里用，GET /cloud 只报条数。

### 8.2 进出时机

| 进场 | 条件 |
|---|---|
| 自动 | `reconcile()` 连续失败 `STANDALONE_FAILS = 2` 次（30 分钟一轮 ≈ 1 小时，熬过抖动又不至于停一天），只进一次、不刷日志 |
| 手动 | `POST /cloud/standalone {action:'on'}` |

| 退场 | 条件 |
|---|---|
| 自动 | 某轮同步通了且两边改动判清（见 8.3），由 `converge()` 退出 |
| 手动 | `POST /cloud/standalone {action:'off'}` —— 但**有 pending 冲突时返回 409**，设备文件一个字节不动 |

> 409 这条是必须的：退出独立运行会清掉 `pendingKv`，而 `baseline` 还停在进入独立运行前那份，
> 紧跟的 `reconcile()` 就会把这批本地改动当成普通改动直接推上云 —— 等于替用户选了「用本机」。
> 所以「没点之前不推也不拉」这条承诺，是靠这道前置检查守住的。

### 8.3 恢复时的冲突判定（`converge()`）

独立运行期间探测轮用 `syncRound({applyRemote:false})`：**只把包读回来，不落地**。
否则云端那份先落到本机，就等于替用户选了云端。落地与否由判定结果决定：

| 本地改动 | 云端改动 | 处理 |
|---|---|---|
| 空 | 空 | 直接退出独立运行 |
| 有 | 空 | 本地值推上去（单向），退出 |
| 空 | 有 | `applyKV(remote)` 落地（单向），退出 |
| 有 | 有 | **谁也不动谁**：本地改动钉进 `conflict.pendingKv`，本机继续独立运行，等用户选 |

有待选冲突时再同步只探测、不判 —— 否则下一轮会判成「只有本地改动 → 本地赢」，把冲突煮没了。

### 8.4 `POST /cloud/conflict {choice:'local'|'cloud'|'newest'}`

| choice | 做什么 |
|---|---|
| `local` | `pendingKv` 全量推上去，云端被覆盖 |
| `cloud` | `pullAll(0)` 拉全量 `applyKV` 覆盖本机 |
| `newest` | 逐 path 并集比 `t`，大者胜：本地胜的推上去、云端胜的落下来 |

三种都只碰「配置 / 人设 / 账号备注」这些云端同源的路径；密钥文件与快爆登录态不在 KV 里，
`applyKV` 从不写它们。完成后：baseline = 新快照、清 conflict、退出独立运行。

注意 `newest` 里 `pullAll` 已经把云端那份落盘了，**本地胜出的值必须再写回本机一次**，
否则本地赢的那份反而被覆盖成旧值。

### 8.5 接口

```
GET  /dsh-hykb/api/cloud   -> 追加 standalone:{on,since,reason,failStreak} 与 conflict:{pending,at,localCount,remoteCount}
POST /dsh-hykb/api/cloud/standalone {action:'on'|'off'}  -> 200 {ok,note,standalone,conflict,account,sync,lease,device}
                                                           有 pending 冲突且 action=off -> 409
POST /dsh-hykb/api/cloud/conflict   {choice}             -> 200 {ok,note,summary:{pushed,pulled},...}
                                                           无待选冲突 -> 400
```

### 8.6 客户端

- 同步 pill：`独立运行 · 云端连不上`（auto）/ `独立运行 · 手动`（manual）；主备 pill 同期间显示「独立运行中，不再等租约」。
- 云同步段：`立即断开云端（独立运行）` 与 `重新连接` 二选一，断开前二次确认，文案写明「不退出登录，云同步仍在」。
- 冲突提示条：`conflict.pending` 时**账号区置顶**（收起态也可见 —— 要人做决定的东西不藏在折叠体里），
  正文「当前方案与云端不一致，使用哪种方案？」+ [用本机][用云端][逐字段取新] + 小字「你决定前，本机继续独立运行，不会推也不会拉。」
- 有 pending 冲突时「重新连接」禁用，说明文案改为「先在上面选一边」。

**回归测试**：`node --test tests/cloud-standalone.test.mjs`（14 条）。

