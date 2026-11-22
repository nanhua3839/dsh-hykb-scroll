// Cookie 头的字节安全：fetch 按 ByteString 校验 header 值，一个中文字符就让请求
// 在本地就抛 "Cannot convert argument to a ByteString … value of 30340"（30340 = 「的」）。
// 昵称是唯一可能带非 ASCII 的字段，所以「拼 header 时转义」这件事必须有单测兜着。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cookieHeader, cookieValue, keepUauth } from '../tools/lib/cred.mjs'

// 真实 Pauth 形状：uid|nickname|avatar|credential|expires|sign|hmac
const PAUTH = '162319955|nanhua%E7%9A%84%E5%A4%A7%E8%82%A5%E9%B1%BC|https%3A%2F%2Fimga.3839.com%2F162319955%3Ft%3D1793357884|5e4fb40081938e357b834d4a36c323229|1824988330|1|b2c52a03cf4fb845769421733f9cb17d'
const ASCII_ONLY = /^[\x20-\x7E]*$/
const ENCODED_NICK = 'nanhua%E7%9A%84%E5%A4%A7%E8%82%A5%E9%B1%BC'

test('cookieHeader 遇到中文昵称：输出纯 ASCII，Pauth 原样保留', () => {
  const h = cookieHeader({
    uid: '162319955',
    Pauth: PAUTH,
    Uauth: 'mobile|20261031|.|1793456642|abc',
    nickname: 'nanhua的大肥鱼',
  })
  assert.match(h, ASCII_ONLY, 'header 值必须是 ASCII：' + h)
  assert.ok(h.includes('Pauth=' + PAUTH), 'Pauth 里的 | 和 % 不能被二次编码')
  assert.ok(h.includes('nickname=' + ENCODED_NICK), '昵称应按 UTF-8 百分号编码：' + h)
})

test('转义后拼进 Headers 不再抛 ByteString（复现原崩溃点）', () => {
  const h = cookieHeader({ uid: '162319955', Pauth: PAUTH, nickname: 'nanhua的大肥鱼' })
  // 旧实现走到这一步会抛 TypeError：Cannot convert argument to a ByteString
  assert.doesNotThrow(() => new Headers({ cookie: h }))
})

test('四字节 emoji 也安全（不拆代理对）', () => {
  const h = cookieHeader({ uid: '1', nickname: '大肥鱼🐟' })
  assert.match(h, ASCII_ONLY, h)
  assert.doesNotThrow(() => new Headers({ cookie: h }))
})

test('值里的分号 / 空白被转义，不会把 cookie 拆成两条', () => {
  assert.equal(cookieValue('a;b c'), 'a%3Bb%20c')
  // 已经编码的、以及 Pauth 这类只有 ASCII 的值一个字节都不动
  const pauth = 'x|y%2Fz|w'
  assert.equal(cookieValue(pauth), pauth)
})

test('keepUauth：同一 Pauth 下沿用旧 Uauth，换会话则不沿用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-cred-'))
  const file = path.join(dir, 'credentials.json')
  fs.writeFileSync(file, JSON.stringify({ uid: '1', Pauth: PAUTH, Uauth: 'mobile|x|.|1|hex' }))
  try {
    // 手贴只给 Pauth 时，不能把上一份可用的 Uauth 抹成空
    assert.equal(keepUauth(file, { Pauth: PAUTH }).Uauth, 'mobile|x|.|1|hex')
    // 换了 Pauth = 换了一个会话，旧 Uauth 拼上去会 5003 异地登录，宁可不带
    assert.equal(String(keepUauth(file, { Pauth: '999|other' }).Uauth ?? ''), '')
    // 显式给了新值就照用
    assert.equal(keepUauth(file, { Pauth: PAUTH, Uauth: 'new-ticket' }).Uauth, 'new-ticket')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
