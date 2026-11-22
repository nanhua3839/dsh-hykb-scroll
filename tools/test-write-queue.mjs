// 写队列的隔离测试：不碰真凭据、不消耗真额度。
//
//   PLUGIN_DIR=~/.dsh/profiles/web/node_modules/dsh-hykb-scroll node tools/test-write-queue.mjs
//   PLUGIN_DIR=. node tools/test-write-queue.mjs
//
// 六组断言：
//   A 三条写并发 → 全部成功、按写冷却节奏依次落地、台账 3 次、队列归零
//   B 写额度用尽 → 立刻拒绝，不排队
//   C 冷却 300s > 排队上限 → 立刻拒绝，不干等
//   D 前一个写失败 → 写槽在 finally 里释放，下一次照样能发
//   E 十条并发 → 前 8 条排队，后 2 条明确拒绝「写队列已满」
//   F 三条读并发 → 不被写队列串行化
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.PLUGIN_DIR ? path.resolve(process.env.PLUGIN_DIR) : path.resolve(scriptDir, '..')

/* ── 1. 隔离 HOME / DSH_HOME，务必在 import 之前 ── */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-wq-'))
const home = path.join(tmp, 'home')
const dsh = path.join(home, '.dsh')
const creds = path.join(home, '.hykb-ai')
fs.mkdirSync(dsh, { recursive: true })
fs.mkdirSync(creds, { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home
process.env.DSH_HOME = dsh

const cfgFile = path.join(dsh, 'hykb-scroll.config.json')
const ledgerFile = path.join(creds, 'traffic-ledger.json')

/** 生产值太慢（写冷却 120s / 全局间隔 1500ms），测试里压小；语义不变。 */
const BASE_RISK = {
  minGapMs: 10, gapJitterMs: 0,
  readHourly: 600, readDaily: 3000,
  writeHourly: 12, writeDaily: 30,
  writeGapSec: 1,
  backoffOnBlock: [60, 300, 900],
}
const setRisk = (over = {}) => {
  fs.writeFileSync(cfgFile, JSON.stringify({ risk: { ...BASE_RISK, ...over } }, null, 2) + '\n')
}
const dayKey = (now = Date.now()) => {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
const seedLedger = (l = {}) => {
  const today = dayKey()
  fs.writeFileSync(ledgerFile, JSON.stringify({ readDay: today, writeDay: today, ...l }, null, 2) + '\n')
}
const ledger = () => JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))

/* ── 2. 打桩 fetch：只记录调用时刻，不出网 ── */
let calls = []
let failNext = 0
globalThis.fetch = async (url) => {
  calls.push({ url: String(url), at: Date.now() })
  if (failNext > 0) { failNext--; throw new Error('boom（打桩网络错误）') }
  return { status: 200, ok: true, headers: { get: () => null, getSetCookie: () => [] } }
}

/* ── 3. 载入被测模块（必须在上面的 env 之后） ── */
const { guardedFetch, trafficState } = await import(pathToFileURL(path.join(root, 'tools/lib/traffic.mjs')).href)

const W = () => guardedFetch('https://bbs.3839.com/w', { method: 'POST' }, 'write')
const R = () => guardedFetch('https://bbs.3839.com/r', {}, 'read')
const ms = (t) => Date.now() - t

const results = []
const ok = (name, extra = '') => { results.push(['✅', name]); console.log('✅ ' + name + (extra ? '  ' + extra : '')) }
const fail = (name, e) => { results.push(['❌', name, e]); console.log('❌ ' + name + '  ' + (e?.stack || e)) }

async function main() {
  /* A. 三条写并发：排队后按冷却节奏依次发，一条都不丢 */
  try {
    setRisk({ writeGapSec: 1 })
    seedLedger()
    calls = []
    const t = Date.now()
    const rs = await Promise.all([W(), W(), W()])
    assert.equal(rs.filter((r) => r.status === 200).length, 3, '三条都应成功')
    const at = calls.map((c) => c.at)
    assert.equal(at.length, 3)
    for (let i = 1; i < at.length; i++) {
      assert.ok(at[i] - at[i - 1] >= 900, '相邻写间隔 ' + (at[i] - at[i - 1]) + 'ms < 900ms')
    }
    assert.equal(trafficState().writeQueue, 0, '队列应归零')
    assert.equal(ledger().writeHour, 3, '台账应记 3 次写')
    ok('A 三条写并发：全部成功，间隔 ' + (at[1] - at[0]) + 'ms / ' + (at[2] - at[1]) + 'ms，总耗时 ' + ms(t) + 'ms')
  } catch (e) { fail('A 三条写并发', e) }

  /* B. 写额度用尽：立刻拒，不排队 */
  try {
    setRisk({ writeHourly: 1 })
    seedLedger({ writeHour: 1, writeHourTs: Date.now(), writeDayCount: 1 })
    calls = []
    const t = Date.now()
    await assert.rejects(W, (e) => /写预算用尽/.test(e.message), '应报写预算用尽')
    assert.ok(ms(t) < 500, '应立刻返回，实际 ' + ms(t) + 'ms')
    assert.equal(calls.length, 0, '不应发出请求')
    ok('B 写额度用尽：' + ms(t) + 'ms 立刻拒绝')
  } catch (e) { fail('B 写额度用尽', e) }

  /* C. 冷却远超排队上限：立刻拒，不干等 3 分钟 */
  try {
    setRisk({ writeGapSec: 300 })
    seedLedger({ lastWriteAt: Date.now(), writeHour: 0, writeHourTs: Date.now(), writeDayCount: 0 })
    calls = []
    const t = Date.now()
    await assert.rejects(W, (e) => /排队已超上限/.test(e.message), '应报排队已超上限')
    assert.ok(ms(t) < 500, '应立刻返回，实际 ' + ms(t) + 'ms')
    assert.equal(calls.length, 0)
    ok('C 冷却 300s > 上限：' + ms(t) + 'ms 立刻拒绝')
  } catch (e) { fail('C 冷却超上限', e) }

  /* D. 前一个写失败：写槽在 finally 释放，下一次照样能发 */
  try {
    setRisk({ writeGapSec: 0.05 })
    seedLedger()
    calls = []
    failNext = 1
    await assert.rejects(W, /boom/)
    const r = await W()
    assert.equal(r.status, 200)
    assert.equal(trafficState().writeQueue, 0, '失败后队列也应归零')
    ok('D 写失败后写槽释放：第二次成功，队列 ' + trafficState().writeQueue)
  } catch (e) { fail('D 写失败后释放', e) }

  /* E. 十条并发：前 8 条排队，后 2 条明确拒绝 */
  try {
    setRisk({ writeGapSec: 0.05 })
    seedLedger()
    calls = []
    const t = Date.now()
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => W()))
    const good = rs.filter((x) => x.status === 'fulfilled')
    const bad = rs.filter((x) => x.status === 'rejected')
    assert.equal(good.length, 8, '应成功 8 条，实际 ' + good.length)
    assert.equal(bad.length, 2, '应拒绝 2 条，实际 ' + bad.length)
    for (const b of bad) assert.match(b.reason.message, /写队列已满/)
    assert.equal(trafficState().writeQueue, 0)
    ok('E 十条并发：8 成功 / 2 拒绝「写队列已满」，' + ms(t) + 'ms')
  } catch (e) { fail('E 队列上限', e) }

  /* F. 读不排队 */
  try {
    setRisk({ writeGapSec: 1 })
    seedLedger()
    calls = []
    const t = Date.now()
    const rs = await Promise.all([R(), R(), R()])
    assert.equal(rs.length, 3)
    assert.equal(calls.length, 3)
    // 判据是「没被 1 秒的写冷却卡住」。Windows 上 harden() 走 icacls，每次落盘约 100ms，
    // 所以给到 900ms；真要串行化会 ≥1s。
    assert.ok(ms(t) < 900, '读不该被写队列串行化，实际 ' + ms(t) + 'ms')
    assert.equal(trafficState().writeQueue, 0)
    ok('F 三条读并发：' + ms(t) + 'ms 完成，不受写队列影响')
  } catch (e) { fail('F 读不排队', e) }
}

try {
  await main()
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

const bad = results.filter((r) => r[0] === '❌')
console.log('')
if (bad.length) {
  console.log('FAILED ' + bad.length + '/' + results.length)
  process.exitCode = 1
} else {
  console.log('ALL PASS (' + results.length + ' 组，' + (process.env.PLUGIN_DIR || '.') + ')')
}
