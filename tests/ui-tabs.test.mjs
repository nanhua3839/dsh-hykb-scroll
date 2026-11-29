/**
 * 板块 / 分区模型的守门测试（一级导航 + 分区卡）。
 *
 * 与 ui.test.mjs 分开的理由：那边验的是「整页能渲染、各板块内容正确」，
 * 这里只验一件容易被后续改动悄悄破坏的事 —— **没有设置项被挤出导航**。
 * 顶部一排板块是唯一导航，板块里每个分区是一张卡；任何一个 sec 只要没进 BANDS，
 * 它那几行就再也点不到了：页面不报错、测试也不会红，只是用户永远找不到。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'lib', 'client.js')

function makeReact() {
  return {
    createElement: () => null,
    useState: (init) => [init, () => {}],
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  }
}

const src = fs.readFileSync(CLIENT, 'utf8')
let factory = null
const sandbox = {
  window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f } } },
  document: { querySelector: () => null, createElement: () => ({ setAttribute() {}, textContent: '' }), head: { appendChild() {} } },
}
new Function('window', 'document', src)(sandbox.window, sandbox.document)
const mod = factory((name) => {
  if (name !== 'react') throw new Error('未知依赖：' + name)
  return makeReact()
})
const { BANDS, SECTIONS, FIELDS, sectionOfField } = mod

test('板块 8 个、分区 20 个，分区 key 不重名', () => {
  assert.equal(BANDS.length, 8, '板块数不是 8：' + BANDS.length)
  assert.equal(SECTIONS.length, 20, '分区数不是 20：' + SECTIONS.length)
  const keys = SECTIONS.map((s) => s.key)
  assert.equal(new Set(keys).size, keys.length, '分区 key 重复：' + keys.join(','))
})

test('每个板块至少一个分区、都有名字；序号 1–7 连续且「运行」不编号', () => {
  for (const b of BANDS) {
    assert.ok(Array.isArray(b.sections) && b.sections.length >= 1, '板块没有分区：' + b.name)
    assert.ok(b.name && typeof b.name === 'string', '板块缺名字：' + b.key)
    for (const s of b.sections) assert.ok(s.name && typeof s.name === 'string', '分区缺名字：' + s.key)
  }
  const nos = BANDS.filter((b) => b.no).map((b) => b.no)
  assert.deepEqual(nos, [1, 2, 3, 4, 5, 6, 7], '板块序号不连续：' + nos.join(','))
  const run = BANDS.find((b) => b.key === 'run')
  assert.ok(run, '缺少「运行」板块')
  assert.equal(run.no, undefined, '「运行」不该有步骤序号')
  assert.equal(run.sections.length, 3, '「运行」应该收三块：运行记录 / 浏览记录 / 运行日志·自检')
})

test('每个板块的分区数就是用户看到的那张表', () => {
  // 1 登录账号 / 2 接上 AI / 3 她是谁 / 4 互动 /
  // 5 刷论坛 · 日报发帖 / 6 自动点赞 · 自动回关 / 7 安全阀 / 运行（不编号）
  assert.deepEqual(BANDS.map((b) => b.sections.length), [2, 3, 1, 4, 3, 2, 2, 3])
  assert.deepEqual(BANDS.map((b) => b.key),
    ['login', 'ai', 'who', 'interaction', 'browse', 'auto', 'risk', 'run'])
  // 「自动回帖」不再是板块：它的内容并进了 互动 → 被动互动
  assert.ok(!BANDS.some((b) => b.name.includes('自动回帖')), '「自动回帖」不该再是板块名')
  assert.deepEqual((BANDS.find((b) => b.key === 'interaction') || {}).sections.map((s) => s.key),
    ['interaction.active', 'interaction.passive', 'interaction.content', 'interaction.lists'])
  assert.deepEqual((BANDS.find((b) => b.key === 'auto') || {}).sections.map((s) => s.key),
    ['like.all', 'focus.all'])
})

test('每个设置项都有归属分区，且那个分区真的在某个板块里', () => {
  const orphan = []
  for (const f of FIELDS) {
    const part = sectionOfField(f)
    if (!part) { orphan.push(f.path.join('.')); continue }
    assert.ok(SECTIONS.some((s) => s.key === part), f.path.join('.') + ' 指向一个不存在的分区：' + part)
  }
  assert.deepEqual(orphan, [], '这些设置项没有归属分区（点不到）：' + orphan.join(', '))
})

test('sectionOfField 的分派是纯函数：同样输入同样输出，且覆盖没 path 的索引项', () => {
  const a = FIELDS.map((f) => sectionOfField(f))
  const b = FIELDS.map((f) => sectionOfField(f))
  assert.deepEqual(a, b)
  assert.equal(sectionOfField({ sec: 'login', key: 'acct.switch', path: [] }), 'login.accounts', '换账号该落在账号清单卡')
  assert.equal(sectionOfField({ sec: 'reply', path: ['listen', 'replies', 'maxAgeMin'] }), 'interaction.passive',
    '自动回帖的字段一律落到「互动 · 被动互动」');
  assert.equal(sectionOfField({ sec: 'reply', path: ['listen', 'maxTopicsPerTick'] }), 'interaction.passive',
    '原来在「其他设置」里的那几条也落到「互动 · 被动互动」')
  assert.equal(sectionOfField({ sec: 'ai', key: 'relay.add', path: [] }), 'ai.relay', '中转站索引项该落在中转站卡')
})
