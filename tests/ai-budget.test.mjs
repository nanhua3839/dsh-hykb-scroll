// 回归：推理模型把 max_tokens 全烧在 reasoning_content 上时，content 为空、finish_reason=length。
// 线上真实事故：自检「AI 接口」一栏报「AI 返回空内容」（maxTokens: 8 + deepseek-flash）。
// 期望行为：这种情况自动加预算重发一次，而不是把整条线路判死。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hykb-ai-budget-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = path.join(home, '.dsh')
fs.mkdirSync(path.join(home, '.dsh'), { recursive: true })
fs.mkdirSync(path.join(home, '.hykb-ai'), { recursive: true })

const { chat } = await import('../tools/lib/ai.mjs')

const cfg = {
  ai: { baseUrl: 'https://ai.example/v1', model: 'reasoner', apiKey: 'k', relays: [], activeRelay: 'direct', fallback: false, temperature: 0.3, maxTokens: 100 },
  prompt: { suffix: '' },
}

/** 造一个「只有思维链、没有正文」的响应。 */
const truncated = () => new Response(JSON.stringify({
  choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: '', reasoning_content: '我们需要回答用户。用户要求「只' } }],
}), { status: 200, headers: { 'content-type': 'application/json' } })

test('content 空 + finish_reason=length → 加预算重发一次并返回正文', async () => {
  const realFetch = globalThis.fetch
  const budgets = []
  let call = 0
  globalThis.fetch = async (url, init) => {
    budgets.push(JSON.parse(String(init?.body)).max_tokens)
    call += 1
    if (call === 1) return truncated()
    return new Response(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const text = await chat([{ role: 'user', content: '只回复两个字：收到' }], { cfg, maxTokens: 8, temperature: 0 })
    assert.equal(text, '收到')
    assert.equal(budgets.length, 2, '应当只重发一次')
    assert.equal(budgets[0], 8)
    assert.ok(budgets[1] > 8, '第二次的预算必须更大：' + budgets[1])
  } finally { globalThis.fetch = realFetch }
})

test('content 空但不是截断（没有 finish_reason=length）→ 不重发，直接报错', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    await assert.rejects(
      () => chat([{ role: 'user', content: 'hi' }], { cfg, maxTokens: 8 }),
      /AI 返回空内容/,
    )
    assert.equal(calls, 1, '不是截断就不该重发')
  } finally { globalThis.fetch = realFetch }
})

test('已给足预算仍被截断 → 重发一次后照旧报错，不死循环', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; return truncated() }
  try {
    await assert.rejects(
      () => chat([{ role: 'user', content: 'hi' }], { cfg, maxTokens: 1500 }),
      /AI 返回空内容/,
    )
    assert.ok(calls <= 2, '最多重发一次，实际 ' + calls + ' 次')
  } finally { globalThis.fetch = realFetch }
})

test.after(() => { fs.rmSync(home, { recursive: true, force: true }) })
