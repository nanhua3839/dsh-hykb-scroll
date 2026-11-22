// 限流层：所有出网请求都必须过这里。
// 读 600/时·3000/天，写 12/时·30/天，写冷却 120 秒，全局最小间隔 1500ms。
// 撞到风控就全局暂停并指数退避，值写死不开放旋钮 —— 出事没人调得回来。
//
// 写为什么改成排队（2026-11-19）：
// 发帖 / 回帖 / 楼中楼 / 点赞 / 回关共用同一个写槽，旧实现抢不到就当场抛错、当轮作废；
// 三条定时写线各有自己的定时器，于是每轮一起冲、一起被拦，日志一片
// 「写冷却中，还需 N 秒」，看着像功能坏了，而台账里写额度还剩一大截。
// 现在冷却未过就排队等到点再发；额度用尽 / 风控暂停 / 队满 / 等超上限仍然立刻抛。
import fs from 'node:fs'
import { ledgerPath, credDir, ensureDir, harden } from './paths.mjs'
import { config } from './config.mjs'

const DAY = 86400000
const HOUR = 3600000

/** 排队上限：再多就别排了 —— 几分钟后才发出去的回复，语境早变了。 */
const WRITE_QUEUE_MAX = 8
/** 单条写最多等这么久（含排队）；超了宁可这次不发。 */
const WRITE_WAIT_MAX_MS = 180000

let lastAt = 0
let pausedUntil = 0
let blockRound = 0

/** 上一个写结束的 Promise；每个写进来先换掉链尾再 await 旧的，天然按到达顺序串行。 */
let writeTail = Promise.resolve()
/** 当前排队 + 在飞的写数量（trafficState().writeQueue 直接读它）。 */
let writeDepth = 0

function load() {
  try { return JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')) } catch { return {} }
}
function save(l) {
  ensureDir(credDir())
  const f = ledgerPath()
  // 带 pid 的临时名：两个进程同时保存时不会互相踩掉写了一半的文件。
  const tmp = f + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(l, null, 2), { mode: 0o600 })
  harden(tmp)
  fs.renameSync(tmp, f)
  harden(f)
}

/** 切天用本地日期（UTC 日在东八区要到 08:00 才翻页，用户看到的"今天"会错位）。 */
function dayKey(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

function nowBuckets(l) {
  const now = Date.now()
  const today = dayKey(now)
  const rd = l.readDay === today || l.writeDay === today ? l : {}
  const read = rd.readHourTs && now - rd.readHourTs < HOUR ? (rd.readHour || 0) : 0
  const write = rd.writeHourTs && now - rd.writeHourTs < HOUR ? (rd.writeHour || 0) : 0
  return {
    day: rd.readDay || rd.writeDay || '',
    readHour: read,
    readDay: rd.readDay === today ? (rd.readDayCount || 0) : 0,
    writeHour: write,
    writeDay: rd.writeDay === today ? (rd.writeDayCount || 0) : 0,
    lastWriteAt: rd.lastWriteAt || 0,
  }
}

function bump(kind) {
  const l = load()
  const today = dayKey()
  const now = Date.now()
  if (l.readDay !== today) { l.readDay = today; l.readDayCount = 0 }
  // 写日计数原来只写 writeDayCount、从不写 writeDay，导致 nowBuckets 永远读到 0，
  // risk.writeDaily 形同不存在。这里补上日期戳，两道日上限才都真的生效。
  if (l.writeDay !== today) { l.writeDay = today; l.writeDayCount = 0 }
  if (!l.readHourTs || now - l.readHourTs >= HOUR) { l.readHourTs = now; l.readHour = 0 }
  if (!l.writeHourTs || now - l.writeHourTs >= HOUR) { l.writeHourTs = now; l.writeHour = 0 }
  if (kind === 'read') { l.readHour = (l.readHour || 0) + 1; l.readDayCount = (l.readDayCount || 0) + 1 }
  else { l.writeHour = (l.writeHour || 0) + 1; l.writeDayCount = (l.writeDayCount || 0) + 1; l.lastWriteAt = now }
  save(l)
  return nowBuckets(l)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 单次请求硬超时。没有它，一次网络挂起就能让 sched.tick 永不返回，界面还显示"运行中"。 */
export const TIMEOUT_MS = 20000

/** 给任何 fetch 的 init 补一个 AbortSignal（调用方自己传了就不动）。 */
export function withTimeout(init = {}, ms = TIMEOUT_MS) {
  if (init.signal) return init
  return { ...init, signal: AbortSignal.timeout(ms) }
}

/** 风控暂停中：读和写都得立刻停 —— 排队的写更不该在这时候挤上去。 */
function assertNotPaused() {
  const now = Date.now()
  if (pausedUntil > now) {
    const left = Math.ceil((pausedUntil - now) / 1000)
    throw new Error('风控暂停中，还需 ' + left + ' 秒（撞到 ' + blockRound + ' 级退避）')
  }
}

/** 写预算（不含冷却）。返回当前计数，调用方自己判冷却。 */
function assertWriteRoom(risk) {
  const b = nowBuckets(load())
  if (b.writeHour >= risk.writeHourly) throw new Error('写预算用尽：本小时 ' + b.writeHour + '/' + risk.writeHourly)
  if (b.writeDay >= risk.writeDaily) throw new Error('写预算用尽：今天 ' + b.writeDay + '/' + risk.writeDaily)
  return b
}

/**
 * 取写槽：同一时刻只有一个写在飞，其余按到达顺序排队。
 * @returns {Promise<() => void>} 释放函数；重复调用不会把 depth 减成负数。
 */
async function takeWriteSlot() {
  if (writeDepth >= WRITE_QUEUE_MAX) {
    throw new Error('写队列已满（' + writeDepth + '/' + WRITE_QUEUE_MAX + '），这次先不发')
  }
  writeDepth++
  let release = null
  const prev = writeTail
  writeTail = new Promise((r) => { release = r })
  await prev
  let done = false
  return () => {
    if (done) return
    done = true
    writeDepth--
    release()
  }
}

/**
 * 真正出网：全局最小间隔 + 抖动 + 20 秒硬超时 + 撞风控退避。
 * 读和写共用这一段，加队列时不必复制一份网络逻辑。
 */
async function dispatch(url, init, risk, kind) {
  const wait = risk.minGapMs - (Date.now() - lastAt)
  if (wait > 0) await sleep(wait)
  // 固定毫秒节奏本身就是一个指纹：每 1500ms 一次、误差 0。再抖一层，落在 minGap ± gapJitterMs 里。
  const jit = Math.max(0, Number(risk.gapJitterMs) || 0)
  if (jit) await sleep(Math.floor(Math.random() * jit))
  lastAt = Date.now()

  let res
  try {
    res = await fetch(url, {
      redirect: 'manual',
      ...withTimeout(init),
      headers: { 'user-agent': UA, 'referer': 'https://bbs.3839.com/', ...(init.headers || {}) },
    })
  } catch (e) {
    // 超时也算一种"没拿到"，但不动风控退避计数——那是给平台明确拒绝用的
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error('请求超时（' + Math.round(TIMEOUT_MS / 1000) + 's）：' + url)
    throw e
  }

  bump(kind)

  // 撞风控就全局暂停
  if (res.status === 412 || res.status === 429 || res.status === 403) {
    const secs = risk.backoffOnBlock[Math.min(blockRound, risk.backoffOnBlock.length - 1)] || 300
    pausedUntil = Date.now() + secs * 1000
    blockRound += 1
    throw new Error('撞到风控 HTTP ' + res.status + '，全局暂停 ' + secs + ' 秒')
  }
  if (res.status === 200) blockRound = 0
  return res
}

/**
 * 写请求：排队 + 等冷却，然后走 dispatch。
 *
 * 关键点：
 * 1. 排队后才判额度 —— 额度是全局资源，排队期间可能被前面的写用光；
 * 2. 等完再判一次 —— 多进程或人工改配置时，等待期间台账可能又变了；
 * 3. 抖动 —— 固定毫秒节奏本身是指纹，等到点后再随机 0~800ms；
 * 4. finally 释放 —— 这是唯一能让队列卡死的地方。
 */
async function guardedWrite(url, init) {
  const risk = config().risk
  const queuedAt = Date.now()
  assertNotPaused()                       // 暂停中：连队都不排
  const release = await takeWriteSlot()
  try {
    assertNotPaused()
    let b = assertWriteRoom(risk)
    const gapMs = Math.max(0, Number(risk.writeGapSec) || 0) * 1000
    // 最多等两轮：第一轮从「进槽时」的台账算，第二轮用「等完之后」的新台账再确认一次。
    for (let round = 0; round < 2; round++) {
      const gapLeft = b.lastWriteAt ? gapMs - (Date.now() - b.lastWriteAt) : 0
      if (gapLeft <= 0) break
      if (Date.now() - queuedAt + gapLeft > WRITE_WAIT_MAX_MS) {
        throw new Error('写冷却中，还需 ' + Math.ceil(gapLeft / 1000) + ' 秒（排队已超上限，这次先不发）')
      }
      await sleep(gapLeft + Math.floor(Math.random() * 800))
      assertNotPaused()
      b = assertWriteRoom(risk)
    }
    return await dispatch(url, init, risk, 'write')
  } finally {
    release()
  }
}

/**
 * 受控请求。kind: 'read' | 'write'
 * 返回 Response；读超预算 / 写额度用尽 / 风控暂停 / 写队满 直接抛错（不重试、不偷偷放行）。
 * 写冷却未过不再抛错，而是排队等到冷却点（见文件头注释）。
 */
export async function guardedFetch(url, init = {}, kind = 'read') {
  const risk = config().risk
  if (kind === 'write') return guardedWrite(url, init)

  assertNotPaused()

  const l = load()
  const b = nowBuckets(l)
  // 小时窗口从本窗口第一次读开始算满 60 分钟（不是整点），所以直接报还剩几分钟
  const leftMin = Math.max(1, Math.ceil(((l.readHourTs || Date.now()) + HOUR - Date.now()) / 60000))
  if (b.readHour >= risk.readHourly) throw new Error('读预算用尽：本小时 ' + b.readHour + '/' + risk.readHourly + '，约 ' + leftMin + ' 分钟后恢复（可在「安全阀」调高）')
  if (b.readDay >= risk.readDaily) throw new Error('读预算用尽：今天 ' + b.readDay + '/' + risk.readDaily + '，明天 0 点恢复（可在「安全阀」调高）')

  return dispatch(url, init, risk, 'read')
}

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'

export function trafficState() {
  const b = nowBuckets(load())
  return { ...b, pausedForSec: Math.max(0, Math.ceil((pausedUntil - Date.now()) / 1000)), blockRound, writeQueue: writeDepth }
}
