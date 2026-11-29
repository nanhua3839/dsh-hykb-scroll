# 维修记录（接手必读）

> 面向：下一个接手 `dsh-hykb-scroll` 的 AI 或人。
> 这里只记「线上真出过、且代码层面会复发」的坑；排障过程与证据在会话里，不复述。

---

## 0. 先认清哪一份代码在跑

| 东西 | 路径 | 备注 |
| --- | --- | --- |
| 源码 / 工作区 | 本仓库（`dsh-hykb-scroll`） | 改这里只是改源码 |
| 线上插件 | `~/.dsh/profiles/web/node_modules/dsh-hykb-scroll` | **真在跑的是这份** |
| 生效方式 | — | 插件在进程启动时 `import` 一次：改**代码**必须重启 `dsh web`；改**数据**（`~/.hykb-ai/**`、配置）每个请求重读，立即生效 |

2026-11-22 13:17 线上从 0.5.0 升到 0.6.0，把当时手打在 `node_modules` 里的补丁全盖掉了。
**只要重新装一次包，所有「改数据 + 改代码」的本地补丁都会消失**，所以修复必须落进源码。

2026-11-27 实测本机安装形态变了：`~/.dsh/plugins/dsh-hykb-scroll` 与
`~/.dsh/profiles/desktop/node_modules/dsh-hykb-scroll` 都是 **junction**，指回本工作区。
所以「改源码 = 改线上」，但生效条件分两半：

- **宿主侧**（`lib/index.js`、`tools/**`）：插件在进程启动时 `import` 一次 → 必须重载插件 / 重启 `dsh web`；
- **设置页半边**（`lib/client.js`）：随页面加载注入 → 刷新页面即可。

先用 `Get-Item <路径> | Select-Object LinkType,Target` 确认真实形态，别照着旧结论假设。

## 1. 通知读失败（@我的 / 回复我的 永远 0 命中）

两个独立根因，必须分开验：

| # | 根因 | 表现 | 落点 |
| - | --- | --- | --- |
| 1 | Cookie 头里有中文昵称 | `Cannot convert argument to a ByteString … value of 30340`（30340 = 「的」）；请求**本地就抛，一次都没发出去** | `tools/lib/cred.mjs` `cookieValue()` |
| 2 | 凭据缺 `Uauth` | 服务端回 `{"code":0,"msg":"登录错误,请重新登录"}`；论坛读写却一切正常 | `tools/lib/cred.mjs` `keepUauth()` + 手补数据 |

- 消息中心（`ac=message&mode=3|1`）只认 `Uauth`；`uid/Pauth/nickname` 只够论坛。
- `Uauth` 形如 `mobile|20261031|.|1793456642|<hex>`，**不能从 Pauth 推**，只能沿用旧会话。
- **同一会话判定**：Pauth 与 Uauth 必须一起变。混用 = `5003 账号异地登录`，比缺 Uauth 更糟。
- 代码层护栏：写凭据时 `Uauth` 为空 → 若旧文件 Pauth 相同就沿用旧 Uauth（不同则不沿用）。
- 拼 header 时把非 ASCII 与 `;` 做百分号编码；`Pauth` 的 `|`、`%` 一个字节都不动。
- 日志侧 `watch.mjs` `noticeFailText()` 把 `code 0 登录错误` 直接翻成「缺 Uauth，去补四条 cookie」。

复发点：**每次重新扫码登录**，`deriveCred()` 会把昵称解码成中文落盘 —— 落盘可读是对的，
所以编码必须发生在**拼 header 那一步**（已有单测 `tests/cred-cookie.test.mjs` 兜着）。

## 2. 写冷却改成排队（`tools/lib/traffic.mjs`）

旧实现：抢不到 30/120 秒的写槽就**当场抛错、当轮作废**，三条写线每轮一起冲、一起被拦，
日志一片「写冷却中，还需 N 秒」，而台账里额度还剩一大截。

现在：冷却未过 → 排队等到点再发（+ ≤0.8s 抖动）；硬拦仍然立刻抛。
常量 `WRITE_QUEUE_MAX = 8`、`WRITE_WAIT_MAX_MS = 180000`（写死，暂不进配置）。
写槽在 `finally` 释放；`trafficState().writeQueue` 暴露当前排队数。

```bash
PLUGIN_DIR=. node tools/test-write-queue.mjs                                   # 源码
PLUGIN_DIR=~/.dsh/profiles/web/node_modules/dsh-hykb-scroll node tools/test-write-queue.mjs
```

> 注意上限与默认冷却的相互作用：`writeGapSec` 默认 **120 秒**，而上限是 3 分钟 ——
> 一轮最多只能消化 2 条写，第 3 条会报「排队已超上限」。若线上把 `writeGapSec` 调成 30 秒，
> 则一轮 6 条。要更多就得动 `WRITE_WAIT_MAX_MS`，别动额度。

## 3. `session-delivery.js` 的 `undefined` signal

宿主 core 有一处 `signal.throwIfAborted()` 没做空值保护，调用方不传 signal 就报
`Cannot read properties of undefined (reading 'throwIfAborted')`。`send()` 里兜
`const abort = signal || new AbortController().signal`，后续一律用 `abort`。

## 4. 一分钟自检

- [ ] `node --check` 过一遍改过的文件。
- [ ] `node --test tests/cred-cookie.test.mjs` 5 项全过。
- [ ] `PLUGIN_DIR=. node tools/test-write-queue.mjs` → `ALL PASS (6 组)`。
- [ ] 确认改的是 `node_modules` 里那份，不是只改源码。
- [ ] 线上日志 `grep -c "通知读失败"` = 0，且能看到 `[atme] 通知 N 条，可用 M 条`。

## 5. 别做的事

1. **别随手重启 `dsh web`**：`ppid=1`、无 systemd 托管，杀了不回来；而且当前 AI 会话就住在里面。要重启先让用户确认。
2. **别覆盖 `~/.hykb-ai/credentials.json`**（root 单号布局那份）：迁移与回滚都靠它。
3. **别拿写接口试错**：`replyOperate` / `commentOperate` 会真的发出去，还有写额度与冷却。
4. **别为了「修好」调低 `risk.readDaily` 守卫**：额度用尽不是 bug。
5. **别只改源码就宣布修好**：线上跑的是 `node_modules` 那份。

## 6. 掩码回传把真密钥覆盖成一串点（2026-11-27）

**症状**：判官密钥明明填过，设置页却一直显示 8 个点；真去用它时接口报 401，
打开 `~/.hykb-ai/judge-key` 里面是 `••••••••`。

**根因**：GET `/dsh-hykb/api/settings` 把密钥回显成掩码，设置页**整份配置回写**，
而 `POST /settings` 只对 `ai.apiKey` 做了「掩码 = 没改」的判断，`ai.judge.apiKey` 没做 ——
`writeConfig()` 见到非空字符串就 `saveJudgeKey(掩码)`，真密钥被覆盖。

**修法**（别再退回旧写法）：

- 判断一律用 `isMask(v)`（`/^•+$/`），不要跟字面量 `'••••••••'` 比 ——
  掩码长度现在是**真实密钥长度**（`maskOf()`），字面量比较必然漏。
- 三处密钥都要过一道：`ai.apiKey` / `ai.judge.apiKey` / `safety.maskword.key`；中转站那张 `keys` 表同理。
- 掩码或空串 = 不改；要换密钥就填新的。
- 回归测试：`tests/mask-length.test.mjs`（含「掩码回传后 judge-key 不变」这条）。

**同类坑**：以后凡是新增一个「存在独立文件里、GET 回显成掩码」的密钥字段，必须同时加进这条判断，
否则下一次「整份配置回写」就会把它覆盖掉。

## 7. 取二维码「操作太繁忙」（2003，2026-11-27）

**症状**：设置页点「扫码登录」弹 `取二维码失败：{"code":2003,"msg":"操作太繁忙","result":[]}`。

**根因**：不是登录态坏、也不是 cookie 问题 —— 是 **平台对 `QRcodeCreate` 有硬限流**。
实测：连续取码第 1–6 次全是 `code:100`，第 7 次起全部 `2003`，**约 50 秒后才恢复**。
所以触发条件就是「连着点了几次重新获取」，而旧代码既没有冷却也没有退避，
一撞上就把平台原始回包直接拼成错误文案甩给界面。

**修法**（`tools/lib/hykb-api.mjs`）：

| 位置 | 做法 |
| - | - |
| `qrCreate()` | **默认不重试**（锁窗约 50 秒，3 秒级重试打在窗口里纯属浪费）。`retries`/`delayMs` 留给调用方显式传，且间隔必须大于锁窗 |
| `qrErrorText()` | 2003 翻成「太频繁，等 1 分钟左右再点」；未知码保留原文方便排查 |
| `/auth/qr/start` | 5 秒取码冷却（`QR_START_GAP_MS`），冷却内回 429 且**不发请求**；错误文案统一走 `qrErrorText` |
| `tools/lib/login.mjs` | CLI 的 `login` 同一个 `qrErrorText`，两条入口文案不分叉 |

**别再做的事**：不要靠「多重试几次」解决 2003 —— 限流窗口约 50 秒，
退避超过这个窗口才有意义，狂重试只会把恢复时间往后推。要连扫几个号，就隔开 1 分钟。

**回归测试**：`node --test tests/qr-busy.test.mjs`（6 条：重试边界 / 非 2003 不重试 / 文案 / 路由 503 / 路由 429 冷却）。
## 8. 自检「AI 接口」报「AI 返回空内容」（2026-11-28）

**症状**：一键自检里「AI 接口」一栏红着，detail 是

`直连：AI 返回空内容：{"id":"…","model":"deepseek-flash","choices":[{"message":{"content":"","reasoning_content":"我们需要回答用户。用户要求「只"},"finish_reason":"length"}]}`

爬帖/回帖本身是正常的（同一时间日志里还有「回复了一条评论」），所以不是线路坏、不是密钥错。

**根因**：**推理模型把 max_tokens 全花在思维链上**。自检那一步写死 `maxTokens: 8`，
`deepseek-flash` 先写 `reasoning_content`，8 个 token 连一句思维链都写不完，
正文 `content` 为空、`finish_reason: "length"` —— `chatOnce` 见 content 为空就抛「AI 返回空内容」，
把一条好线路判死。同类现场：`digest.mjs` 的点赞判定也是 `maxTokens: 8`，推理模型下必然空。

**修法**（别退回旧写法）：

| 位置 | 做法 |
| - | - |
| `ai.mjs` `postOnce()` | 只发一次请求；content 为空且 `finish_reason==='length'` 时抛带 `emptyContent`/`finishReason` 的错误 |
| `ai.mjs` `chatOnce()` | 上面这个错误 → 预算提到 `max(64, 原值×4)`（上限 2000）**重发一次**；不是截断就照旧抛 |
| 极小预算的调用点 | `selftest.mjs` 与 `digest.mjs` 的 8 → 64 |

- 只重发一次、只在 `length` 截断时重发：非推理模型不会因为这条多花一个 token，真被截断也不会死循环。
- 空内容 ≠ 拒答：`refusal` 仍走 `safetyBlocked`，不参与重发。

**回归测试**：`node --test tests/ai-budget.test.mjs`（3 条：截断→重发拿到正文 / 非截断不重发 / 预算已够仍截断也不死循环）。



