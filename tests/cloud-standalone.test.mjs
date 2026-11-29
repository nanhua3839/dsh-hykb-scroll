import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 「独立运行」的端到端测试：不联网，云函数用 fetch 桩顶掉。
// 覆盖：连续失败自动进独立运行 → 不等租约照跑（listen/browse 的 run 不 409）→ 冲突判定 →
// /cloud/conflict 三种选择各一次 → 手动开关。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-cloud-standalone-'))
process.env.USERPROFILE = home
process.env.HOME = home
const CFG = path.join(home, '.dsh', 'hykb-scroll.config.json')
process.env.HYKB_SCROLL_CONFIG = CFG
fs.mkdirSync(path.dirname(CFG), { recursive: true })
fs.mkdirSync(path.join(home, '.hykb-ai', 'accounts', '1001'), { recursive: true })
fs.writeFileSync(CFG, JSON.stringify({
  listen: { enabled: false },
  browse: { enabled: false },
  profiles: { activePersona: 'p1', personas: [{ id: 'p1', label: '默认人设' }], accounts: [{ id: '1001', label: '小号' }] },
}, null, 2))
fs.writeFileSync(path.join(home, '.hykb-ai', 'active-account'), '1001\n')
fs.writeFileSync(path.join(home, '.hykb-ai', 'accounts', '1001', 'credentials.json'), JSON.stringify({ uid: '1001', Pauth: 'p1|x' }))
const SECRET = path.join(home, '.hykb-ai', 'ai-key')
fs.writeFileSync(SECRET, 'SK-MUST-NOT-LEAVE\n')

// 云函数桩：与 cloud-routes.test.mjs 同一份口径，外加一个「云端断网」开关
const calls = []
let stateKv = {}
let leaseOwner = ''
let down = false
globalThis.fetch = async (url, opt = {}) => {
  if (down) throw new Error('getaddrinfo ENOTFOUND nanhua-api')
  const u = new URL(String(url))
  const p = u.pathname.replace(/^.*\/nanhua-api/, '')
  const body = opt.body ? JSON.parse(opt.body) : null
  calls.push({ path: p + (u.search || ''), method: opt.method || 'GET' })
  const reply = (obj) => ({ ok: true, status: 200, json: async () => obj })
  if (p === '/login') return reply({ ok: true, username: 'probe_user', token: 'tok-1' })
  if (p === '/plugin/sync') {
    let applied = 0
    for (const cell of (body.kv || [])) {
      if (!stateKv[cell.p] || Number(cell.t) > Number(stateKv[cell.p].t)) { stateKv[cell.p] = cell; applied += 1 }
    }
    const now = Date.now()
    let mine = false
    if (!leaseOwner || leaseOwner === body.deviceId) {
      if (body.role !== 'off' && body.deviceId) { leaseOwner = body.deviceId; mine = true }
    } else if (body.role === 'primary') { leaseOwner = body.deviceId; mine = true }
    const since = Number(body.since || 0)
    const kv = []
    for (const cell of Object.values(stateKv)) if (!since || Number(cell.t) > since) kv.push(cell)
    return reply({ ok: true, now, kv, applied, mine, holder: leaseOwner ? { deviceId: leaseOwner, deviceName: '台式机', until: now + 2400000 } : null, ttl: 2400000 })
  }
  if (p === '/plugin/state' && (opt.method || 'GET') === 'POST') {
    let applied = 0
    for (const cell of (body.kv || [])) {
      if (!stateKv[cell.p] || Number(cell.t) > Number(stateKv[cell.p].t)) { stateKv[cell.p] = cell; applied += 1 }
    }
    return reply({ ok: true, now: Date.now(), applied })
  }
  if (p === '/plugin/state') {
    const since = Number(u.searchParams.get('since') || 0)
    const kv = []
    for (const cell of Object.values(stateKv)) if (!since || Number(cell.t) > since) kv.push(cell)
    return reply({ ok: true, now: Date.now(), kv })
  }
  if (p === '/plugin/lease') {
    const mine = !leaseOwner || leaseOwner === body.deviceId
    if (mine) leaseOwner = body.action === 'release' ? '' : body.deviceId
    return reply({ ok: true, mine, holder: leaseOwner ? { deviceId: leaseOwner, deviceName: '台式机', until: Date.now() + 90000 } : null, ttl: 90000 })
  }
  if (p === '/plugin/qr/start') return reply({ ok: true, code: 'a'.repeat(32), expiresAt: Date.now() + 300000, url: 'https://example.invalid/link?code=x' })
  return reply({ ok: false, error: 'unexpected ' + p })
}

const plugin = (await import('../lib/index.js')).default
const CL = await import('../tools/lib/cloud.mjs')

const ROUTES = []
const ctx = {
  effect: (fn) => { fn() },
  get: (n) => (n === 'connection' ? { isTrusted: () => true, requestRejection: () => null } : undefined),
  webServer: { register: (o) => { ROUTES.push(o); return () => {} } },
}
plugin.apply(ctx)

const call = async (pathname, { method = 'GET', body } = {}) => {
  const route = ROUTES.find((r) => r.path === pathname)
  assert.ok(route, '缺路由 ' + pathname)
  return new Promise((resolve) => {
    const out = { code: 0, body: '' }
    const res = { writeHead(c) { out.code = c }, end(b) { out.body = String(b || ''); resolve({ code: out.code, json: out.body ? JSON.parse(out.body) : null }) }, writableEnded: false, setHeader() {} }
    const req = {
      method, url: pathname, headers: { host: '127.0.0.1:51548' },
      on(ev, fn) { if (ev === 'data' && body !== undefined) queueMicrotask(() => fn(Buffer.from(JSON.stringify(body), 'utf8'))); if (ev === 'end') queueMicrotask(fn); return req },
      resume() {}, destroy() {}, socket: { remoteAddress: '127.0.0.1' },
    }
    route.handler(req, res)
  })
}

const device = () => JSON.parse(fs.readFileSync(path.join(home, '.hykb-ai', 'plugin-device.json'), 'utf8'))
const readCfg = () => JSON.parse(fs.readFileSync(CFG, 'utf8'))
const writeCfg = (patch) => fs.writeFileSync(CFG, JSON.stringify({ ...readCfg(), ...patch }, null, 2))

test('未登录：新路由只回 400，不抛未捕获异常', async () => {
  const sa = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  assert.equal(sa.code, 200, '没登录也能手动进独立运行（本机自己的事）')
  const off = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'off' } })
  assert.equal(off.code, 200)
  const cf = await call('/dsh-hykb/api/cloud/conflict', { method: 'POST', body: { choice: 'local' } })
  assert.equal(cf.code, 400)
  assert.match(String(cf.json.error), /登录/)
  const st = await call('/dsh-hykb/api/cloud')
  assert.equal(st.json.standalone.on, false)
  assert.equal(st.json.conflict.pending, false)
})

test('新路由的入参把关：405 / 400', async () => {
  const notPost = await call('/dsh-hykb/api/cloud/standalone')
  assert.equal(notPost.code, 405)
  const badAction = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'whatever' } })
  assert.equal(badAction.code, 400)
  const badChoice = await call('/dsh-hykb/api/cloud/conflict', { method: 'POST', body: { choice: 'whatever' } })
  assert.equal(badChoice.code, 400)
})

test('登录后：先来一轮正常同步，打住基线', async () => {
  const r = await call('/dsh-hykb/api/cloud/auth', { method: 'POST', body: { action: 'login', username: 'probe_user', password: 'secret123' } })
  assert.equal(r.code, 200)
  const sync = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  assert.equal(sync.code, 200, JSON.stringify(sync.json))
  const st = await call('/dsh-hykb/api/cloud')
  assert.equal(st.json.standalone.on, false, '一开始不在独立运行')
  assert.equal(st.json.standalone.failStreak, 0)
  assert.equal(st.json.device.role === 'off', false)
})

test('连续 2 次同步失败 → 自动进独立运行，并记一条运行日志', async () => {
  down = true
  try {
    const first = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
    assert.equal(first.code, 500, '第一轮失败照旧报错')
    let st = await call('/dsh-hykb/api/cloud')
    assert.equal(st.json.standalone.on, false, '只失败一次还不该转')
    assert.equal(st.json.standalone.failStreak, 1, '失败次数要看得见')

    const second = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
    assert.equal(second.code, 500)
    st = await call('/dsh-hykb/api/cloud')
    assert.equal(st.json.standalone.on, true, '连续两次失败要自动转独立运行')
    assert.equal(st.json.standalone.reason, 'auto')
    assert.ok(st.json.standalone.since > 0, '要记下什么时候开始的')
    assert.equal(st.json.standalone.failStreak, 0, '进独立运行后计数归零，不刷屏')
  } finally { down = false }

  assert.equal(device().standalone.on, true, '独立运行要落盘，重启后还记得')
  assert.equal(device().role, 'secondary', '角色一个字节都不动')
  assert.equal(fs.readFileSync(SECRET, 'utf8'), 'SK-MUST-NOT-LEAVE\n', '密钥文件不许被碰')
})

test('独立运行期间：listen / browse 的 run 不再被 409 拒绝', async () => {
  const st = await call('/dsh-hykb/api/cloud')
  assert.equal(st.json.standalone.on, true)
  assert.equal(st.json.account.loggedIn, true, '独立运行不等于退出登录')

  // 副机上以前这里会 409；独立运行时必须放行到业务逻辑（不真的回帖，只验证没被挡）
  writeCfg({ listen: { enabled: false }, browse: { enabled: false } })
  const listen = await call('/dsh-hykb/api/listen', { method: 'POST', body: { action: 'run' } })
  assert.notEqual(listen.code, 409, 'listen 不该再被待命拦下：' + JSON.stringify(listen.json))
  const browse = await call('/dsh-hykb/api/browse', { method: 'POST', body: { action: 'run', dry: true } })
  assert.notEqual(browse.code, 409, 'browse 不该再被待命拦下：' + JSON.stringify(browse.json))
})

test('独立运行期间：本地改动不上推，基线原地不动（云端连不上也不停云同步逻辑）', async () => {
  const before = JSON.stringify(stateKv)
  writeCfg({ browse: { enabled: true, perDay: 5 } })
  const r = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  assert.equal(r.code, 200, JSON.stringify(r.json))
  assert.equal(r.json.sync.error, '', '这轮通了，错误要清掉')
  // 这一轮云端没有改动、本地有改动 → 单向合并：推上去并退出独立运行
  const st = await call('/dsh-hykb/api/cloud')
  assert.equal(st.json.standalone.on, false, '只有一边改动时单向合并后自动退出')
  assert.notEqual(JSON.stringify(stateKv), before, '本地改动要推上去（单向合并）')
})

test('手动 on / off：on 立刻进独立运行，off 跑一次 reconcile 且不改角色', async () => {
  await call('/dsh-hykb/api/cloud/role', { method: 'POST', body: { role: 'secondary' } })
  const on = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  assert.equal(on.code, 200, JSON.stringify(on.json))
  assert.equal(on.json.ok, true)
  assert.equal(on.json.standalone.on, true)
  assert.equal(on.json.standalone.reason, 'manual')
  assert.equal(on.json.account.loggedIn, true)
  assert.ok(on.json.lease, '回包里带着租约账目')

  const off = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'off' } })
  assert.equal(off.code, 200, JSON.stringify(off.json))
  assert.equal(off.json.standalone.on, false)
  assert.equal(device().role, 'secondary', '退出独立运行不改角色')
  assert.equal(CL.state().loggedIn, true)
})

test('冲突：两边都改过 → 写 pending、继续独立运行，谁也不动', async () => {
  // 先回到干净的同步点
  await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  // 手动进独立运行（此刻 baseline = 现在这份本地快照）
  await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  // 本地改一处
  writeCfg({ browse: { enabled: true, perDay: 7 } })
  // 云端也改一处（另一台机器）
  stateKv['cfg.listen.enabled'] = { p: 'cfg.listen.enabled', v: true, t: Date.now() + 1000 }
  // 这一轮两边都有改动 → 应该只弹冲突
  const r = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  assert.equal(r.code, 200, JSON.stringify(r.json))
  const st = await call('/dsh-hykb/api/cloud')
  assert.equal(st.json.standalone.on, true, '有冲突时本机继续独立运行')
  assert.equal(st.json.conflict.pending, true)
  assert.ok(st.json.conflict.localCount >= 1)
  assert.ok(st.json.conflict.remoteCount >= 1)
  assert.ok(st.json.conflict.at > 0)
  const dev = device()
  assert.ok(dev.conflict && dev.conflict.pendingKv, '本地改动要钉在文件里')
  assert.ok(dev.conflict.pendingKv['cfg.browse.perDay'].v === 7, '钉住的必须是本地那份值')
  assert.equal(readCfg().browse.perDay, 7, '本机配置不许被云端盖掉')
  assert.equal(st.json.account.loggedIn, true)

  // 再同步一轮：冲突还挂着，不许被「只有本地改动」判成「本地赢」
  const again = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  assert.equal(again.code, 200, JSON.stringify(again.json))
  const st2 = await call('/dsh-hykb/api/cloud')
  assert.equal(st2.json.conflict.pending, true, '用户没选之前冲突要一直挂着')
  assert.equal(st2.json.standalone.on, true, '冲突未决时继续独立运行')
  assert.equal(readCfg().browse.perDay, 7, '本地值还在原地')
  assert.equal(readCfg().listen.enabled, false, '云端那份也不许落到本机（等用户选）')
})

test('有冲突时「重新连接」被挡：409，设备文件不动，云端也没被本地改动覆盖', async () => {
  // 上一组测试留下了 pending 冲突：standalone 还开着，pendingKv 里钉着 cfg.browse.perDay=7
  const before = device()
  assert.equal(before.standalone.on, true)
  assert.equal(before.conflict.pending, true)
  const remoteBefore = JSON.stringify(stateKv['cfg.browse.perDay'])
  const pushCountBefore = calls.filter((c) => c.path.startsWith('/plugin/sync')).length

  const r = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'off' } })
  assert.equal(r.code, 409, '有冲突没选之前不许重新连接：' + JSON.stringify(r.json))
  assert.equal(r.json.ok, false)
  assert.match(String(r.json.error), /选一边/)

  // 设备文件一个字节都没动
  const after = device()
  assert.equal(after.standalone.on, true, 'standalone 保持开着')
  assert.equal(after.standalone.reason, before.standalone.reason)
  assert.equal(after.standalone.since, before.standalone.since)
  assert.equal(after.conflict.pending, true, '冲突要保持待选')
  assert.deepEqual(after.conflict.pendingKv, before.conflict.pendingKv, 'pendingKv 不许被抹掉')

  // 关键：这条路径绝不能顺手推一轮，把本地改动盖到云端（等于替用户选了「用本机」）
  assert.equal(calls.filter((c) => c.path.startsWith('/plugin/sync')).length, pushCountBefore, '被挡住的这条路不许发同步请求')
  assert.equal(JSON.stringify(stateKv['cfg.browse.perDay']), remoteBefore, '云端那一条不许被本地改动覆盖')
  assert.notEqual(Number(stateKv['cfg.browse.perDay'].v), 7, '云端不该出现本地那份值')

  const st = await call('/dsh-hykb/api/cloud')
  assert.equal(st.json.conflict.pending, true)
  assert.equal(st.json.standalone.on, true)
  assert.equal(st.json.account.loggedIn, true, '挡下来也不能动登录态')
})

test('冲突·选 local：本地值推上去，清冲突，退出独立运行', async () => {
  const r = await call('/dsh-hykb/api/cloud/conflict', { method: 'POST', body: { choice: 'local' } })
  assert.equal(r.code, 200, JSON.stringify(r.json))
  assert.equal(r.json.summary.pushed >= 1, true)
  assert.equal(r.json.conflict.pending, false)
  assert.equal(r.json.standalone.on, false)
  assert.equal(r.json.account.loggedIn, true, '不许退出登录')
  assert.equal(Number(stateKv['cfg.browse.perDay'].v), 7, '本地值要上云')
  assert.equal(device().conflict, undefined)
  assert.equal(fs.readFileSync(SECRET, 'utf8'), 'SK-MUST-NOT-LEAVE\n', '密钥文件不许被碰')
  // 没有冲突时再来一次要被拒
  const again = await call('/dsh-hykb/api/cloud/conflict', { method: 'POST', body: { choice: 'local' } })
  assert.equal(again.code, 400)
})

test('冲突·选 cloud：云端全量覆盖本机，账号仍是登录态', async () => {
  await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  writeCfg({ browse: { enabled: true, perDay: 11 } })
  stateKv['cfg.listen.enabled'] = { p: 'cfg.listen.enabled', v: true, t: Date.now() + 2000 }
  stateKv['cfg.browse.perDay'] = { p: 'cfg.browse.perDay', v: 3, t: Date.now() + 2000 }
  const sync = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  assert.equal(sync.code, 200, JSON.stringify(sync.json))
  assert.equal((await call('/dsh-hykb/api/cloud')).json.conflict.pending, true)

  const r = await call('/dsh-hykb/api/cloud/conflict', { method: 'POST', body: { choice: 'cloud' } })
  assert.equal(r.code, 200, JSON.stringify(r.json))
  assert.equal(r.json.conflict.pending, false)
  assert.equal(r.json.standalone.on, false)
  assert.equal(r.json.account.loggedIn, true, 'cloud 分支绝不退出登录')
  assert.ok(r.json.summary.pulled >= 1)
  assert.equal(readCfg().browse.perDay, 3, '云端值要盖回本机')
  assert.equal(fs.readFileSync(SECRET, 'utf8'), 'SK-MUST-NOT-LEAVE\n', 'cloud 分支不许动密钥文件')
})

test('冲突·选 newest：逐 path 比 t，大者胜（本地赢的上去、云端赢的下来）', async () => {
  await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  // 本地改 browse.perDay（这一条本地更新），同时云端改 listen.enabled + 一条更旧/更新的对照组
  writeCfg({ browse: { enabled: true, perDay: 21 } })
  const base = Date.now()
  stateKv['cfg.listen.enabled'] = { p: 'cfg.listen.enabled', v: true, t: base + 5000 }
  stateKv['cfg.browse.perDay'] = { p: 'cfg.browse.perDay', v: 999, t: 1 }   // 云端这条很旧 → 本地赢
  stateKv['cfg.browse.enabled'] = { p: 'cfg.browse.enabled', v: false, t: base + 5000 } // 云端这条很新 → 云端赢
  const sync = await call('/dsh-hykb/api/cloud/sync', { method: 'POST', body: { direction: 'push' } })
  assert.equal(sync.code, 200, JSON.stringify(sync.json))
  assert.equal((await call('/dsh-hykb/api/cloud')).json.conflict.pending, true)

  const r = await call('/dsh-hykb/api/cloud/conflict', { method: 'POST', body: { choice: 'newest' } })
  assert.equal(r.code, 200, JSON.stringify(r.json))
  assert.equal(r.json.conflict.pending, false)
  assert.equal(r.json.standalone.on, false)
  assert.equal(r.json.account.loggedIn, true)
  assert.equal(Number(stateKv['cfg.browse.perDay'].v), 21, '本地那条更新 → 推到云端')
  assert.equal(readCfg().browse.perDay, 21, '本地那条更新 → 本机也留着本地值，不被云端旧值盖掉')
  assert.equal(readCfg().browse.enabled, false, '云端那条更新 → 落到本机')
  assert.equal(readCfg().listen.enabled, true, '只有云端改过的也要下来')
  assert.equal(fs.readFileSync(SECRET, 'utf8'), 'SK-MUST-NOT-LEAVE\n')
})

test('没有冲突时「重新连接」照常成功：standalone.on 变 false', async () => {
  // 上一组测试已经把冲突选掉了（newest），这里确认 off 的常路没被那道闸误伤
  const on = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  assert.equal(on.code, 200, JSON.stringify(on.json))
  assert.equal(on.json.standalone.on, true)
  assert.equal(on.json.conflict.pending, false)

  const off = await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'off' } })
  assert.equal(off.code, 200, '没冲突时必须放行：' + JSON.stringify(off.json))
  assert.equal(off.json.ok, true)
  assert.equal(off.json.standalone.on, false)
  assert.equal(off.json.conflict.pending, false)
  assert.equal(off.json.account.loggedIn, true, '退出独立运行不等于退出登录')
  assert.equal(device().standalone.on, false, '要落盘')
  assert.equal(device().conflict, undefined, '没有冲突就不该留下 conflict 字段')
})

test('退出登录只由 /cloud/logout 做：独立运行与冲突都不碰令牌', async () => {
  const tok = JSON.parse(fs.readFileSync(path.join(home, '.hykb-ai', 'plugin-account.json'), 'utf8')).token
  assert.ok(tok, '此刻还该是登录态')
  await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'on' } })
  await call('/dsh-hykb/api/cloud/standalone', { method: 'POST', body: { action: 'off' } })
  const after = JSON.parse(fs.readFileSync(path.join(home, '.hykb-ai', 'plugin-account.json'), 'utf8')).token
  assert.equal(after, tok, '独立运行的开关不许动令牌')
})
