import test from 'node:test'
import assert from 'node:assert/strict'
import { matchTrigger } from '../tools/lib/trigger.mjs'
import { normalizeListen } from '../lib/index.js'

const me = { uid: '41227777', nickname: 'nanhua' }

test('富文本 kb-contact 三种引号写法都算触发', () => {
  assert.equal(matchTrigger('<kb-contact data-id="41227777" data-value="@nanhua"/> 在吗', me).via, 'rich')
  assert.equal(matchTrigger("<kb-contact data-id='41227777' /> x", me).via, 'rich')
  assert.equal(matchTrigger('<kb-contact data-id=41227777 /> x', me).via, 'rich')
})

test('纯文本「@昵称」不再算触发', () => {
  assert.equal(matchTrigger('@nanhua 在吗', me).hit, false)
  assert.equal(matchTrigger('@nanhua在吗', me).hit, false)
  assert.equal(matchTrigger('@nanhua, 在吗', me).hit, false)
  assert.equal(matchTrigger('@nanhua2 也不是叫我', me).hit, false)
})

test('只认我自己的 uid，别人被 @ 不算', () => {
  assert.equal(matchTrigger('<kb-contact data-id="41227778"/> x', me).hit, false)
  assert.equal(matchTrigger('<kb-contact data-id="4122777"/> x', me).hit, false)
})

test('无关内容不触发', () => {
  assert.equal(matchTrigger('随便说点什么 @someone', me).hit, false)
  assert.equal(matchTrigger('', me).hit, false)
  assert.equal(matchTrigger(undefined, me).hit, false)
})

test('没配昵称也照认富文本', () => {
  const n = { uid: '41227777' }
  assert.equal(matchTrigger('@nanhua 在吗', n).hit, false)
  assert.equal(matchTrigger('<kb-contact data-id="41227777"/> x', n).hit, true)
})

test('旧配置里的 triggerMode / scanMine 归一化时被丢掉，且不抛错', () => {
  const l = {
    triggerMode: 'plain',
    scanMine: { enabled: true, maxTopicsPerTick: 2 },
    maxTopicsPerTick: 6,
  }
  normalizeListen(l)
  assert.equal('triggerMode' in l, false)
  assert.equal('scanMine' in l, false)
  assert.equal(l.maxTopicsPerTick, 6)
  // 空对象 / 脏值也不许抛
  const empty = {}
  normalizeListen(empty)
  assert.equal('triggerMode' in empty, false)
  assert.equal('scanMine' in empty, false)
  const dirty = { triggerMode: null, scanMine: 'nope' }
  normalizeListen(dirty)
  assert.equal('triggerMode' in dirty, false)
  assert.equal('scanMine' in dirty, false)
})
