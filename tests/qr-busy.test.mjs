/**
 * 取二维码的限流处理。
 * 平台对 QRcodeCreate 有硬限流：实测连取 6 次成功后回 {"code":2003,"msg":"操作太繁忙"}，
 * 约 50 秒才恢复。这里只钉两件事：2003 会重试、其他码不重试，且文案是人话。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { qrCreate, qrErrorText, QR_BUSY_CODE } from '../tools/lib/hykb-api.mjs'

const reply = (code) => ({
  headers: { getSetCookie: () => [] },
  text: async () => JSON.stringify(code === 100
    ? { code: 100, msg: '请求成功', result: { qrcode: 'AUTH:abc' } }
    : { code, msg: '操作太繁忙', result: [] }),
})

/** 把 globalThis.fetch 换成一串预设回包，返回调用计数。 */
function stubFetch(codes) {
  const orig = globalThis.fetch
  let n = 0
  globalThis.fetch = async () => reply(codes[Math.min(n++, codes.length - 1)])
  return { calls: () => n, restore: () => { globalThis.fetch = orig } }
}

test('默认不重试：锁窗 50 秒，3 秒级重试只会多占风控额度', async () => {
  const s = stubFetch([QR_BUSY_CODE, 100])
  try {
    const r = await qrCreate()
    assert.equal(r.data.code, QR_BUSY_CODE)
    assert.equal(s.calls(), 1, '默认只发一次')
  } finally { s.restore() }
})

test('调用方显式开了重试：2003 会重试，拿到码就停', async () => {
  const s = stubFetch([QR_BUSY_CODE, 100])
  try {
    const r = await qrCreate({ retries: 2, delayMs: 0 })
    assert.equal(r.data.code, 100)
    assert.equal(r.data.result.qrcode, 'AUTH:abc')
    assert.equal(s.calls(), 2)
  } finally { s.restore() }
})

test('一直 2003 就用尽重试后返回最后一次回包', async () => {
  const s = stubFetch([QR_BUSY_CODE])
  try {
    const r = await qrCreate({ retries: 2, delayMs: 0 })
    assert.equal(r.data.code, QR_BUSY_CODE)
    assert.equal(s.calls(), 3, '1 次原始 + 2 次重试')
  } finally { s.restore() }
})

test('其他错误码不重试（重试只会再占一次风控额度）', async () => {
  const s = stubFetch([500])
  try {
    const r = await qrCreate({ retries: 2, delayMs: 0 })
    assert.equal(r.data.code, 500)
    assert.equal(s.calls(), 1)
  } finally { s.restore() }
})

test('2003 翻译成可照做的提示，未知码保留原文', () => {
  assert.match(qrErrorText({ code: 2003, msg: '操作太繁忙' }), /太频繁|限流/)
  assert.match(qrErrorText({ code: 2003, msg: '操作太繁忙' }), /1 分钟/)
  assert.match(qrErrorText({ code: 500, msg: '炸了' }), /500/)
})
/* ── 路由级：/auth/qr/start 的人话与冷却 ── */
import plugin from '../lib/index.js'

const LOOPBACK = { host: '127.0.0.1:51548' }
function fakeRes() {
  const out = { code: 0, body: '' }
  return { out, setHeader() {}, writeHead(c) { out.code = c }, end(b) { out.body = String(b || '') }, writableEnded: false }
}
function fakeReq() {
  const raw = ''
  const req = {
    method: 'POST', url: '/', headers: LOOPBACK, body: raw,
    on(ev, fn) {
      if (ev === 'data' && raw) queueMicrotask(() => fn(Buffer.from(raw, 'utf8')))
      if (ev === 'end') queueMicrotask(() => fn())
      return req
    },
    resume() {}, destroy() {}, socket: { remoteAddress: '127.0.0.1' },
  }
  return req
}
function boot() {
  const routes = []
  const ctx = {
    effect: (fn) => { fn() },
    get: (n) => (n === 'connection' ? { isTrusted: () => true, requestRejection: () => null } : undefined),
    webServer: { register: (o) => { routes.push(o); return () => {} } },
  }
  plugin.apply(ctx)
  return routes.find((x) => String(x.path || x.pathname).endsWith('/dsh-hykb/api/auth/qr/start'))
}

test('/auth/qr/start：撞上 2003 时把限流翻成人话，不吐裸 JSON', async () => {
  const s = stubFetch([QR_BUSY_CODE])
  try {
    const res = fakeRes()
    await boot().handler(fakeReq(), res)
    assert.equal(res.out.code, 503)
    const j = JSON.parse(res.out.body)
    assert.equal(j.ok, false)
    assert.match(j.error, /太频繁|限流/)
    assert.doesNotMatch(j.error, /2003/, '不要把平台错误码直接甩给用户')
  } finally { s.restore() }
})

test('/auth/qr/start：取码成功后连点会撞冷却，别把额度打在重试上', async () => {
  const s = stubFetch([100])
  try {
    const route = boot()
    const first = fakeRes()
    await route.handler(fakeReq(), first)
    assert.equal(first.out.code, 200)
    assert.ok(JSON.parse(first.out.body).ok)

    // 后台调度也会走 fetch，所以只看这两次调用之间的增量，别断言绝对次数
    const before = s.calls()
    const second = fakeRes()
    await route.handler(fakeReq(), second)
    assert.equal(second.out.code, 429)
    assert.match(JSON.parse(second.out.body).error, /频繁/)
    assert.equal(s.calls(), before, '冷却期内不该再发一次取码请求')
  } finally { s.restore() }
})
