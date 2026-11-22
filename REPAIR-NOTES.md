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
