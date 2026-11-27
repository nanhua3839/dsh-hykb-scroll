/**
 * 「一键添加 DSH 配置」的离线测试。
 *
 * 场景：临时目录里造一份 DSH 家目录（.credentials.yaml 的 refs + profiles/demo 的
 * cordis.patch.yml），验证四件事：
 *   1. 能读出 DSH 里配好的线路：地址 / 模型 / 密钥位数，默认线路排第一；
 *   2. 密钥只在服务端出现：GET /dsh 的响应里没有明文，只有位数；
 *   3. 「填主线路」把地址 / 模型 / 密钥落到本插件自己的配置与 ai-key 文件里；
 *   4. 破甲线路、没密钥的线路、不存在的 id 都拒收，且不写半份。
 *
 * 平台替身：这里一个网络请求都不发（/dsh 只读磁盘与写本地文件）。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-dsh-'))
const dsh = path.join(home, '.dsh')
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = dsh
process.env.HYKB_SCROLL_CONFIG = path.join(dsh, 'hykb-scroll.config.json')
fs.mkdirSync(path.join(dsh, 'profiles', 'demo'), { recursive: true })
fs.mkdirSync(path.join(home, '.hykb-ai'), { recursive: true })

const DEEPSEEK_KEY = 'sk-' + 'd'.repeat(32)     // 35 位
const OPEN_KEY = 'open-key-1234567'             // 16 位
const BETA_KEY = 'sk-beta-inline-9999'          // 20 位
const BAD_KEY = 'sk-bad-00000000'               // 15 位

fs.writeFileSync(path.join(dsh, '.credentials.yaml'), [
  'version: 1',
  'refs:',
  '  DEEPSEEK_API_KEY: ' + DEEPSEEK_KEY,
  '  OPEN_KEY: "' + OPEN_KEY + '"',
  'records:',
  '  deepseek-account-platform/default:',
  '    kind: grant',
  '    payload:',
  '      version: 1',
  '      token: should-not-be-used',
  '',
].join('\n'))

const PATCH = [
  '- id: agent-default-model',
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  '  config:',
  '    provider: deepseek-account',
  '    model: deepseek-flash',
  '- id: llm-pi-ai',
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  '  config:',
  '    providers:',
  '      alpha:',
  '        displayName: 甲线路',
  '        apiKeyEnv: OPEN_KEY',
  '        api: openai-chat',
  '        baseURL: https://alpha.test/v1',
  '        models:',
  '          - id: alpha-1',
  '            name: alpha-1',
  '          - id: alpha-2',
  '      beta:',
  '        displayName: 乙线路',
  '        apiKey: ' + BETA_KEY,
  '        api: openai-responses',
  '        baseURL: https://beta.test',
  '        models:',
  '          - id: beta-1',
  '      gamma:',
  '        displayName: 丙线路',
  '        baseURL: https://gamma.test/v1',
  '        models:',
  '          - id: gamma-1',
  '      bad:',
  '        displayName: 破甲线路',
  '        apiKey: ' + BAD_KEY,
  '        api: openai-chat',
  '        baseURL: https://bad.test/v1',
  '        models:',
  '          - id: bad-1',
  '',
].join('\n')
fs.writeFileSync(path.join(dsh, 'profiles', 'demo', 'cordis.patch.yml'), PATCH)
// 备份文件里的废弃线路不许被读出来
fs.writeFileSync(path.join(dsh, 'profiles', 'demo', 'cordis.patch.yml.bak-20260101-000000'), [
  '    providers:',
  '      stale:',
  '        baseURL: https://stale.test/v1',
  '        models:',
  '          - id: stale-1',
  '',
].join('\n'))

const LOOPBACK = { host: '127.0.0.1:51548' }
function makeCtx() {
  const routes = []
  const ctx = {
    effect: (fn) => { fn() },
    get: (n) => (n === 'connection' ? { isTrusted: () => true, requestRejection: () => null } : undefined),
    webServer: { register: (o) => { routes.push(o); return () => {} } },
  }
  return { ctx, routes }
}
function fakeRes() {
  const out = { code: 0, body: '' }
  return { out, setHeader() {}, writeHead(c) { out.code = c }, end(b) { out.body = String(b || '') }, writableEnded: false }
}
function fakeReq(headers = LOOPBACK, body = '') {
  const handlers = {}
  const req = {
    method: 'GET', url: '/', headers, body,
    on(ev, fn) {
      handlers[ev] = fn
      if (ev === 'data' && body) queueMicrotask(() => fn(Buffer.from(body, 'utf8')))
      if (ev === 'end') queueMicrotask(() => fn())
      return req
    },
    resume() {}, destroy() {}, socket: { remoteAddress: '127.0.0.1' },
  }
  return req
}
const postReq = (body) => {
  const r = fakeReq(LOOPBACK, typeof body === 'string' ? body : JSON.stringify(body))
  r.method = 'POST'
  return r
}
const find = (routes, suffix) => routes.find((x) => String(x.path || x.pathname).endsWith(suffix))
const readJson = (f) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null }
}
const aiKey = () => {
  try { return fs.readFileSync(path.join(home, '.hykb-ai', 'ai-key'), 'utf8').trim() } catch { return '' }
}
const relayKeys = () => readJson(path.join(home, '.hykb-ai', 'relay-keys.json')) || {}

const DSHMOD = await import('../tools/lib/dsh.mjs')
const { default: plugin } = await import('../lib/index.js')
const { ctx, routes } = makeCtx()
plugin.apply(ctx)

const getDsh = async () => {
  const res = fakeRes()
  await find(routes, '/dsh').handler(fakeReq(), res)
  assert.equal(res.out.code, 200, 'GET /dsh 应该 200，实际 ' + res.out.code + ' ' + res.out.body.slice(0, 300))
  return JSON.parse(res.out.body)
}
const postDsh = async (body) => {
  const res = fakeRes()
  await find(routes, '/dsh').handler(postReq(body), res)
  return { code: res.out.code, json: (() => { try { return JSON.parse(res.out.body) } catch { return {} } })(), raw: res.out.body }
}
const cfgFile = process.env.HYKB_SCROLL_CONFIG

after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch {} })

/* ─────────────── 磁盘解析层 ─────────────── */

test('discover：默认线路排第一，地址 / 模型 / 密钥位数都对，密钥不出现在对外视图里', () => {
  const view = DSHMOD.publicView(DSHMOD.discover())
  const ids = view.candidates.map((c) => c.id)
  assert.equal(view.defaultProvider, 'deepseek-account')
  assert.equal(view.defaultModel, 'deepseek-flash')

  const deep = view.candidates.find((c) => c.id === 'deepseek-official')
  assert.ok(deep, '应该补一条 DeepSeek 官方候选')
  assert.equal(deep.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(deep.model, 'deepseek-flash', '默认模型来自 agent-default-model')
  assert.equal(deep.keyLen, DEEPSEEK_KEY.length)
  assert.equal(deep.isDefault, true)
  assert.equal(view.candidates[0].id, 'deepseek-official', '默认线路必须排第一，实际顺序：' + ids.join(' > '))

  const alpha = view.candidates.find((c) => c.id === 'alpha')
  assert.ok(alpha, '漏了 alpha')
  assert.equal(alpha.baseUrl, 'https://alpha.test/v1')
  assert.equal(alpha.model, 'alpha-1')
  assert.equal(alpha.keyLen, OPEN_KEY.length, 'apiKeyEnv 要按 refs 解析成真实密钥')
  assert.equal(alpha.chatCompat, true)

  const beta = view.candidates.find((c) => c.id === 'beta')
  assert.equal(beta.keyLen, BETA_KEY.length, '内联 apiKey 也要认')
  assert.equal(beta.chatCompat, false, 'openai-responses 不是 chat 接口，要标出来')

  const gamma = view.candidates.find((c) => c.id === 'gamma')
  assert.equal(gamma.hasKey, false)

  assert.ok(!ids.includes('stale'), '备份文件里的废弃线路不该出现')

  // 对外视图里不能有密钥字段
  const raw = JSON.stringify(view)
  for (const secret of [DEEPSEEK_KEY, OPEN_KEY, BETA_KEY, BAD_KEY, 'should-not-be-used']) {
    assert.ok(!raw.includes(secret), '对外视图泄漏了明文：' + secret.slice(0, 6) + '…')
  }
  for (const c of view.candidates) assert.ok(!('key' in c), c.id + ' 带了 key 字段')
})

test('DSH 家目录不存在 / 是空壳：不抛错，回空清单（设置页照旧能手填）', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-dsh-empty-'))
  try {
    const view = DSHMOD.publicView(DSHMOD.discover({ home: empty }))
    assert.equal(view.candidates.length, 0)
    assert.equal(view.defaultProvider, '')
    assert.deepEqual(view.credentialNames, [])
    // 传一个根本不存在的路径也不能炸
    const ghost = DSHMOD.publicView(DSHMOD.discover({ home: path.join(empty, 'nope', 'deeper') }))
    assert.equal(ghost.candidates.length, 0)
  } finally { try { fs.rmSync(empty, { recursive: true, force: true }) } catch {} }
})

/* ─────────────── 路由层 ─────────────── */

test('GET /dsh：列出线路、标注破甲拦截、带上当前配置现状', async () => {
  const j = await getDsh()
  assert.equal(j.ok, true)
  const ids = j.candidates.map((c) => c.id)
  for (const want of ['deepseek-official', 'alpha', 'beta', 'gamma', 'bad']) {
    assert.ok(ids.includes(want), '缺候选 ' + want + '，实际 ' + ids.join(','))
  }
  const bad = j.candidates.find((c) => c.id === 'bad')
  assert.equal(bad.blocked, true, '站名带「破甲」的线路要标成拦截')
  const alpha = j.candidates.find((c) => c.id === 'alpha')
  assert.equal(alpha.blocked, false)
  assert.ok(!j.candidates.some((c) => 'key' in c), 'GET 响应里不许带 key')
  assert.equal(typeof j.current, 'object')
  assert.equal(j.current.hasKey, false, '还没填过密钥')
})

test('加上不存在 / 没密钥 / 破甲线路：一律拒收，且不写半份', async () => {
  const miss = await postDsh({ action: 'add', id: 'nope', target: 'main' })
  assert.equal(miss.code, 404)
  assert.match(miss.json.error, /没有 id/)

  const noKey = await postDsh({ action: 'add', id: 'gamma', target: 'main' })
  assert.equal(noKey.code, 400)
  assert.match(noKey.json.error, /没有密钥/)

  const bad = await postDsh({ action: 'add', id: 'bad', target: 'main' })
  assert.equal(bad.code, 400)
  assert.match(bad.json.error, /破甲模型/)
  assert.equal(aiKey(), '', '被拦下时不该写 ai-key')
  // 配置文件本身可能已经被身份迁移写过（那是 apply 阶段的 persona 迁移），
  // 这里只要求「没有任何 AI 线路被写进去」。
  const cfg = readJson(cfgFile) || {}
  assert.ok(!cfg.ai, '被拦下时不该写 ai 段：' + JSON.stringify(cfg.ai || null))
})

test('填主线路：地址 / 模型 / 密钥落盘，密钥位数与 DSH 里一致', async () => {
  const r = await postDsh({ action: 'add', id: 'alpha', target: 'main' })
  assert.equal(r.code, 200, '应该成功：' + r.raw.slice(0, 300))
  assert.match(r.json.summary, /甲线路/)
  assert.match(r.json.summary, new RegExp('密钥 ' + OPEN_KEY.length + ' 位'))

  const cfg = readJson(cfgFile)
  assert.equal(cfg.ai.baseUrl, 'https://alpha.test/v1')
  assert.equal(cfg.ai.model, 'alpha-1')
  assert.equal(cfg.ai.activeRelay, 'direct', '填主线路要把「先走哪条」拨回直连')
  assert.equal(aiKey(), OPEN_KEY, '密钥要落进 ai-key 文件')
  assert.ok(!JSON.stringify(cfg).includes(OPEN_KEY), '配置文件里不许有明文密钥')

  // 设置页拿到的掩码长度 = 真实长度
  const res = fakeRes()
  await find(routes, '/settings').handler(fakeReq(), res)
  const s = JSON.parse(res.out.body).config
  assert.equal(s.ai.apiKey.length, OPEN_KEY.length)
  assert.equal(s.ai.baseUrl, 'https://alpha.test/v1')
})

test('加为中转站：追加一条 dsh-<id>，密钥进 relay-keys.json', async () => {
  const r = await postDsh({ action: 'add', id: 'beta', target: 'relay' })
  assert.equal(r.code, 200, '应该成功：' + r.raw.slice(0, 300))
  assert.equal(r.json.relayId, 'dsh-beta')
  assert.match(r.json.warn || '', /openai-responses/, '非 chat 接口要给一句提示')

  const cfg = readJson(cfgFile)
  const relay = (cfg.ai.relays || []).find((x) => x.id === 'dsh-beta')
  assert.ok(relay, '中转站没加上')
  assert.equal(relay.baseUrl, 'https://beta.test')
  assert.equal(relay.model, 'beta-1')
  assert.equal(relay.enabled, true)
  assert.match(relay.name, /DSH · 乙线路/)
  assert.equal(relayKeys()['dsh-beta'], BETA_KEY)
  // 主线路不该被动过
  assert.equal(cfg.ai.baseUrl, 'https://alpha.test/v1')
  assert.equal(aiKey(), OPEN_KEY)
})

test('同一线路加两次：id 撞了自动加序号', async () => {
  const r = await postDsh({ action: 'add', id: 'beta', target: 'relay' })
  assert.equal(r.code, 200)
  assert.equal(r.json.relayId, 'dsh-beta-2')
  const cfg = readJson(cfgFile)
  assert.equal((cfg.ai.relays || []).filter((x) => x.id.startsWith('dsh-beta')).length, 2)
})

test('未知 action 只当查询：rescan 回一份最新清单', async () => {
  const r = await postDsh({ action: 'scan' })
  assert.equal(r.code, 200)
  assert.ok(Array.isArray(r.json.candidates) && r.json.candidates.length >= 5)
  assert.equal(r.json.current.hasKey, true, '上一轮已经填过密钥')
  assert.equal(r.json.current.keyLen, OPEN_KEY.length)
})
