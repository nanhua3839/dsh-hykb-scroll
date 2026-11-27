/**
 * 密钥掩码：**点几个就是几个字符**。
 *
 * 以前固定回 '••••••••'（8 个点），不管真实密钥多长 —— 用户看到 8 个点，
 * 既不知道存进去的是不是自己填的那把，也发现不了「判官密钥被一串点覆盖了」。
 *
 * 这个文件盯三件事：
 *   1. GET /settings 回的掩码长度 = 真实密钥长度（ai / judge / maskword 三处）；
 *   2. 前端把掩码原样回传 = 没改密钥：ai-key / judge-key / maskword-key / relay-keys 都不许被点覆盖；
 *   3. 真填了新密钥就照常存，掩码跟着新长度变。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-masklen-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = path.join(home, '.dsh')
process.env.HYKB_SCROLL_CONFIG = path.join(home, '.dsh', 'hykb-scroll.config.json')
fs.mkdirSync(path.join(home, '.dsh'), { recursive: true })
fs.mkdirSync(path.join(home, '.hykb-ai'), { recursive: true })

const CRED = path.join(home, '.hykb-ai')
const read = (f) => {
  try { return fs.readFileSync(path.join(CRED, f), 'utf8').trim() } catch { return '' }
}

const AI_KEY = 'sk-' + 'a'.repeat(32)           // 35 位
const JUDGE_KEY = 'sk-judge-' + 'b'.repeat(28)  // 37 位
const MASK_KEY = 'mw-12345678'                  // 11 位
fs.writeFileSync(path.join(CRED, 'ai-key'), AI_KEY + '\n')
fs.writeFileSync(path.join(CRED, 'judge-key'), JUDGE_KEY + '\n')
fs.writeFileSync(path.join(CRED, 'maskword-key'), MASK_KEY + '\n')
fs.writeFileSync(path.join(CRED, 'relay-keys.json'), JSON.stringify({ 'relay-1': 'relay-secret-abcdef' }))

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

const { default: plugin } = await import('../lib/index.js')
const { ctx, routes } = makeCtx()
plugin.apply(ctx)

const getSettings = async () => {
  const res = fakeRes()
  await find(routes, '/settings').handler(fakeReq(), res)
  assert.equal(res.out.code, 200, 'GET /settings 应该 200，实际 ' + res.out.code + ' ' + res.out.body.slice(0, 200))
  return JSON.parse(res.out.body).config
}
const postSettings = async (cfg) => {
  const res = fakeRes()
  await find(routes, '/settings').handler(postReq({ config: cfg }), res)
  return res
}
const onlyDots = (s) => /^•+$/.test(String(s || ''))

after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch {} })

test('GET /settings：三处掩码的点数 = 真实密钥字符数', async () => {
  const c = await getSettings()
  assert.equal(c.ai.apiKey.length, AI_KEY.length, '主密钥点数不对')
  assert.ok(onlyDots(c.ai.apiKey), '主密钥回显必须是纯点串，实际：' + c.ai.apiKey)
  assert.equal(c.ai.judge.apiKey.length, JUDGE_KEY.length, '判官密钥点数不对')
  assert.ok(onlyDots(c.ai.judge.apiKey), '判官密钥回显必须是纯点串')
  assert.equal(c.safety.maskword.key.length, MASK_KEY.length, '平台预检密钥点数不对')
  assert.ok(onlyDots(c.safety.maskword.key), '平台预检密钥回显必须是纯点串')
  // 明文一个字符都不许出现在回包里
  const body = JSON.stringify(c)
  for (const secret of [AI_KEY, JUDGE_KEY, MASK_KEY, 'relay-secret-abcdef']) {
    assert.ok(!body.includes(secret), '回包泄漏了明文密钥：' + secret.slice(0, 6) + '…')
  }
})

test('掩码原样回传 = 没改：四个密钥文件都不被点覆盖', async () => {
  const c = await getSettings()
  const res = await postSettings(c)   // 整份配置回写，密钥位是掩码
  assert.equal(res.out.code, 200, '保存应该成功，实际 ' + res.out.code + ' ' + res.out.body.slice(0, 300))
  assert.equal(read('ai-key'), AI_KEY, 'ai-key 被掩码覆盖了')
  assert.equal(read('judge-key'), JUDGE_KEY, 'judge-key 被掩码覆盖了（这是老 bug）')
  assert.equal(read('maskword-key'), MASK_KEY, 'maskword-key 被掩码覆盖了')
  assert.equal(JSON.parse(read('relay-keys.json'))['relay-1'], 'relay-secret-abcdef', '中转站密钥被掩码覆盖了')

  // 保存回包里的掩码也得是真实长度，否则界面下一帧就变成 8 个点
  const saved = JSON.parse(res.out.body).config
  assert.equal(saved.ai.apiKey.length, AI_KEY.length, '保存回包的主密钥点数不对')
  assert.equal(saved.ai.judge.apiKey.length, JUDGE_KEY.length, '保存回包的判官密钥点数不对')
})

test('中转站密钥原样送掩码：那条线路的密钥保住', async () => {
  const c = await getSettings()
  const res = fakeRes()
  await find(routes, '/settings').handler(
    postReq({ config: c, keys: { 'relay-1': '•'.repeat(20) } }), res)
  assert.equal(res.out.code, 200)
  assert.equal(JSON.parse(read('relay-keys.json'))['relay-1'], 'relay-secret-abcdef', '掩码被当成新密钥写进 relay-keys 了')
})

test('真填新密钥：照常存，掩码跟着新长度走', async () => {
  const c = await getSettings()
  const fresh = 'sk-fresh-key-1234567'   // 20 位
  const res = await postSettings({ ...c, ai: { ...c.ai, apiKey: fresh } })
  assert.equal(res.out.code, 200, '保存应该成功，实际 ' + res.out.code + ' ' + res.out.body.slice(0, 300))
  assert.equal(read('ai-key'), fresh, '新密钥没落盘')
  const after2 = await getSettings()
  assert.equal(after2.ai.apiKey.length, fresh.length, '掩码没跟着新密钥长度变')
  assert.ok(onlyDots(after2.ai.apiKey))
})

test('空串 = 不改：不会因为一次空提交把能用的密钥抹掉', async () => {
  // 这条是有意为之：掩码回传本来就会被判成「没改」，空串同理。
  // 判官的掩码在服务端还会被置成空串再交给 writeConfig，所以「空 = 不改」是硬约束，
  // 否则每次保存都会把 judge-key 清掉。要换密钥就填新的，不靠清空。
  const before = read('ai-key')
  assert.equal(before, 'sk-fresh-key-1234567', '前置：上一轮刚存进去的新密钥')
  const c = await getSettings()
  const res = await postSettings({ ...c, ai: { ...c.ai, apiKey: '' } })
  assert.equal(res.out.code, 200)
  assert.equal(read('ai-key'), before, '空提交不该动已有密钥')
  const after2 = await getSettings()
  assert.equal(after2.ai.apiKey.length, before.length, '掩码仍然对应真实密钥长度')
})
