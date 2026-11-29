/**
 * 设置页静态渲染测试 —— 没有浏览器也要能验：
 *   1. FIELDS 里每个 path 都真的存在于配置默认值（写错路径 = 界面上是个空框，不报错）
 *   2. 每张卡都能渲染出来，不出现 undefined / NaN / [object Object] 漏到文本里
 *   3. 卡片序号连续、不重号
 *
 * 做法：假 window.__ModuleLoader__ + 假 react（hooks 按调用顺序返回预设值），
 *      递归展开函数组件拿到完整元素树，再遍历取文本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'lib', 'client.js')

/** 假 react：createElement 造朴素节点，hooks 按顺序取值 */
function makeReact(overrides = {}) {
  let i = 0
  const take = (init) => (i - 1 in overrides ? overrides[i - 1] : init)
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter((c) => c != null && c !== false && c !== true) }),
    useState(init) { i += 1; const v = take(init); return [v, () => {}] },
    useCallback(fn) { i += 1; take(fn); return fn },
    useMemo(fn) { i += 1; take(fn); return fn() },
    useEffect() { i += 1 },
    useRef(v) { i += 1; take(v); return { current: v } },
    __reset() { i = 0 },
  }
  return React
}

/** 递归展开：函数组件直接调用，返回元素树 */
function expand(node, depth = 0) {
  if (node == null || node === false) return null
  if (typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map((n) => expand(n, depth))
  if (typeof node.type === 'function') {
    if (depth > 40) throw new Error('组件递归过深：' + (node.type.name || '?'))
    return expand(node.type({ ...node.props, children: node.children }), depth + 1)
  }
  return { ...node, children: (node.children || []).map((c) => expand(c, depth + 1)) }
}

function texts(node, out = []) {
  if (node == null || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const n of node) texts(n, out); return out }
  for (const c of node.children || []) texts(c, out)
  return out
}

function collect(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) collect(n, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children || []) collect(c, pred, out)
  return out
}

/** 从磁盘读默认配置（工具链那份，最全） */
async function defaults() {
  const mod = await import(pathToFileURL(path.join(HERE, '..', 'tools', 'lib', 'config.mjs')).href)
  const D = mod.DEFAULTS || mod.default || null
  // 每个用例拿一份独立副本：几个用例会就地改 D.listen / D.games 来展开正文，
  // 共用同一个对象的话，先跑的用例会把后面用例的前提改掉（用例顺序就成了隐式依赖）。
  return D ? JSON.parse(JSON.stringify(D)) : null
}

async function loadClient(overrides) {
  const src = fs.readFileSync(CLIENT, 'utf8')
  let factory = null
  const React = makeReact(overrides)
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f } } },
    document: { querySelector: () => null, createElement: () => ({ setAttribute() {}, textContent: '' }), head: { appendChild() {} } },
  }
  const fn = new Function('window', 'document', src)
  fn(sandbox.window, sandbox.document)
  assert.ok(factory, 'client.js 没有调用 window.__ModuleLoader__.load')
  const mod = factory((name) => {
    if (name !== 'react') throw new Error('未知依赖：' + name)
    return React
  })
  return { mod, React }
}

test('FIELDS 里每个 path 都存在于默认配置', async () => {
  const { mod } = await loadClient()
  const D = await defaults()
  assert.ok(D, '读不到 tools/lib/config.mjs 的 DEFAULTS')
  const missing = []
  for (const f of mod.FIELDS) {
    const v = f.path.reduce((o, k) => (o == null ? undefined : o[k]), D)
    if (v === undefined) missing.push(f.path.join('.'))
  }
  assert.deepEqual(missing, [], '这些字段路径在配置里不存在：' + missing.join(', '))
})

test('FIELDS 的 sec 都有对应卡片、字段不重复', async () => {
  const { mod } = await loadClient()
  const secs = new Set(mod.FIELDS.map((f) => f.sec))
  // emoji 已没有开关（楼中楼带表情改为默认能力），所以这一组里不再有它
  assert.deepEqual([...secs].sort(), ['ai', 'browse', 'focus', 'games', 'like', 'post', 'prompt', 'reply', 'risk', 'who'])
  const seen = new Set()
  for (const f of mod.FIELDS) {
    const k = f.path.join('.')
    assert.ok(!seen.has(k), '字段重复定义：' + k)
    seen.add(k)
  }
})


/**
 * 板块模型：顶部一排板块胶囊是唯一的导航，默认落在「登录账号」。
 * 把 band 那个 useState 槽位换成别的板块 key，就能静态验证「下面只画这个板块的分区卡」。
 * 槽位按「useState 的调用序号」现算，不写死数字：上面再加一个 useState 时它会漂，
 * 所以这里挨个试，哪个槽位换了之后选中的板块跟着变，就是它。
 */
const BAND_PROBE = 'risk'

let bandSlotCache = null
async function findBandSlot(D, status) {
  if (bandSlotCache != null) return bandSlotCache
  for (let k = 0; k < 80; k += 1) {
    let on = []
    try {
      const { mod, React } = await loadClient({ 0: D, 1: status, [k]: BAND_PROBE })
      React.__reset()
      const tree = expand(React.createElement(mod.HykbScrollSection, {}))
      on = collect(tree, (n) => n.props && n.props.className === 'hks-bandtab' && n.props['data-on'] === 1)
        .map((n) => n.props['data-band'])
    } catch { continue }   // 换错槽位会把别的 state 也改掉，渲染直接抛错：跳过它
    if (on.length > 1) continue
    if (on[0] === BAND_PROBE) { bandSlotCache = k; return k }
  }
  throw new Error('找不到 band 那个 useState 槽位')
}

/** 换板块重渲染：返回展开后的元素树 */
async function renderAt(D, status, slot, band) {
  const { mod, React } = await loadClient({ 0: D, 1: status, [slot]: band })
  React.__reset()
  return expand(React.createElement(mod.HykbScrollSection, {}))
}

/** 在指定板块上渲染整页：只看某个板块的分区卡时用它 */
async function renderBand(D, status, band) {
  const slot = await findBandSlot(D, status)
  return renderAt(D, status, slot, band)
}

/** 一个板块里的分区卡 key（按渲染顺序） */
function partsOf(tree) {
  return collect(tree, (n) => n.props && n.props.className === 'hks-card')
    .map((n) => n.props['data-hks-part']).filter(Boolean)
}

test('整页能渲染：板块胶囊 8 颗、默认选中「登录账号」', async () => {
  const D = await defaults()
  const status = {
    ok: true,
    credentials: { present: true, uid: '123', nickname: '大肥鱼', hasPauth: true },
    aiReady: true,
    traffic: { readHour: 1, readDay: 2, writeHour: 3, writeDay: 4 },
    listen: { running: false, lastTickAt: null, lastError: null },
    browse: { enabled: true, hasSession: true, lastRunAt: null, lastError: null, lastResult: { scanned: 115, picked: 8, replied: 0 } },
  }
  const { mod, React } = await loadClient({ 0: D, 1: status })
  React.__reset()
  const tree = expand(React.createElement(mod.HykbScrollSection, {}))
  const all = texts(tree).join(' ')
  // 页头标题与副标题已按需求删掉，只留「刷新状态」。用页面必有的骨架断言渲染成功：
  // 没有页头标题，但状态条 + 卡片必须出来。
  assert.ok(all.includes('刷新状态'), '页头没渲染出来')
  assert.ok(all.includes('账号'), '状态条没渲染出来')
  for (const bad of ['undefined', 'NaN', '[object Object]']) {
    assert.ok(!all.includes(bad), '文本里漏出了 ' + bad)
  }

  // 板块导航：一排（放不下才换行）胶囊，8 个板块各一颗
  const nav = collect(tree, (n) => n.props && n.props.className === 'hks-bandbar')
  assert.equal(nav.length, 1, '板块导航没渲染出来')
  const tabs = collect(tree, (n) => n.props && n.props.className === 'hks-bandtab')
  assert.equal(tabs.length, mod.BANDS.length, '板块胶囊数与 BANDS 对不上：' + tabs.length)
  assert.equal(tabs.length, 8, '板块胶囊不是 8 个：' + tabs.length)

  // 不再有二级页签：上一版那套 .hks-tab / .hks-bandtabs / .hks-bandrow 全部消失
  for (const gone of ['hks-tab', 'hks-bandtabs', 'hks-bandrow', 'hks-bandname', 'hks-panel']) {
    assert.equal(collect(tree, (n) => n.props && typeof n.props.className === 'string'
      && n.props.className.split(' ').includes(gone)).length, 0, '不该再出现旧的二级页签类：' + gone)
  }

  // 默认停在第一个板块「登录账号」
  const on = collect(tree, (n) => n.props && n.props.className === 'hks-bandtab' && n.props['data-on'] === 1)
  assert.deepEqual(on.map((n) => n.props['data-band']), ['login'], '默认板块不对')

  // 板块标题行：序号 1 + 板块名 + 一句副标题，它本身不是卡
  const bandShell = collect(tree, (n) => n.props && n.props.className === 'hks-band')
  assert.equal(bandShell.length, 1, '板块外壳应该只有一个')
  assert.equal(bandShell[0].props['data-hks-band'], 'login', '板块外壳挂错了板块')
  // 标题行本身不是卡：只有一个 hks-bandhead，且它不在任何 hks-card 里
  const head = collect(bandShell[0], (n) => n.props && n.props.className === 'hks-bandhead')
  assert.equal(head.length, 1, '板块标题行应该正好一个')
  assert.equal(collect(head[0], (n) => n.props && n.props.className === 'hks-card').length, 0,
    '标题行不该套在卡里')

  // 内容区只画当前板块的分区卡：登录账号 = 登录 + 账号清单 两张
  assert.deepEqual(partsOf(tree), ['login.login', 'login.accounts'], '默认板块的分区卡不对')
  assert.ok(texts(tree).join(' ').includes('登录账号'), '板块标题没渲染出来')
})

test('换板块时内容区跟着换：只画这个板块的分区卡，卡数等于它的分区数', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  const { mod } = await loadClient({ 0: D, 1: status })

  // 分区数按表：登录 / AI / 她是谁 / 互动 / 刷论坛 / 自动点赞·自动回关 / 安全阀 / 运行
  // —— 这里直接拿 BANDS 对，两边任何一边改了都会红
  const counts = mod.BANDS.map((b) => b.sections.length)
  assert.deepEqual(counts, [2, 3, 1, 4, 3, 2, 2, 3], '每个板块的分区数不对：' + counts.join(','))

  for (const b of mod.BANDS) {
    const tree = await renderBand(D, status, b.key)
    const parts = partsOf(tree)
    assert.deepEqual(parts, b.sections.map((s) => s.key), b.name + ' 的分区卡不对')
    assert.equal(parts.length, b.sections.length, b.name + ' 的卡数不等于分区数')
    // 外壳只挂这一个板块
    const shell = collect(tree, (n) => n.props && n.props.className === 'hks-band')
    assert.equal(shell.length, 1, b.name + ' 应该只有一个板块外壳')
    assert.equal(shell[0].props['data-hks-band'], b.key, '外壳挂错了板块')
    // 每张卡都要带自己所属的设置卡 sec，搜索跳转与旧测试都靠它
    for (const c of collect(tree, (n) => n.props && n.props.className === 'hks-card')) {
      assert.ok(c.props['data-hks-sec'], b.name + ' 里有卡缺 data-hks-sec')
      assert.ok(c.props['data-hks-part'], b.name + ' 里有卡缺 data-hks-part')
    }
    // 每页都不许漏出脏值
    const all = texts(tree).join(' ')
    for (const bad of ['undefined', 'NaN', '[object Object]']) {
      assert.ok(!all.includes(bad), b.name + ' 板块漏出了 ' + bad)
    }
  }

  // 互动：四张卡同屏，且「被动互动 / 创作内容 / 名单」这些分区名只作为卡片标题出现一次
  const inter = await renderBand(D, status, 'interaction')
  assert.deepEqual(partsOf(inter), ['interaction.active', 'interaction.passive', 'interaction.content', 'interaction.lists'])
  // 标题行会把徽章文字一起算进 h4 文本（「主动开」），所以按前缀比，不按全等
  const heads = collect(inter, (n) => n.type === 'h4').map((n) => texts(n).join(''))
  for (const name of ['主动', '被动互动', '创作内容', '名单']) {
    assert.equal(heads.filter((h) => h.startsWith(name)).length, 1, '分区名「' + name + '」在卡里出现了不止一次（标题重复）')
  }

  // 接上 AI：三张卡，破甲警告留在「基础模型」那张卡里，不飘到外面
  const ai = await renderBand(D, status, 'ai')
  assert.deepEqual(partsOf(ai), ['ai.model', 'ai.relay', 'ai.judge'])
  const aiCards = collect(ai, (n) => n.props && n.props.className === 'hks-card')
  const warnIn = aiCards.filter((c) => texts(c).join(' ').includes('严禁接入破甲模型'))
  assert.equal(warnIn.length, 1, '破甲警告应该正好在 1 张卡里，实际：' + warnIn.length)
  assert.equal(warnIn[0].props['data-hks-part'], 'ai.model', '破甲警告应该留在「基础模型」卡里')
})

test('搜索跳转：tabOfField 与真实渲染位置逐条对得上（含「楼中楼」）', async () => {
  const D = await defaults()
  // 关着的功能不渲染正文，要核正文里的行就得先把它们打开
  D.listen = { ...(D.listen || {}), enabled: true }
  D.browse = { ...(D.browse || {}), enabled: true }
  D.games = { ...(D.games || {}), enabled: true }
  D.followback = { ...(D.followback || {}), enabled: true }
  D.safety = { ...(D.safety || {}), maskword: { ...((D.safety || {}).maskword || {}), enabled: true } }
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: true }, browse: { enabled: true, hasSession: true } }

  const { mod } = await loadClient({ 0: D, 1: status })
  assert.equal(typeof mod.sectionOfField, 'function', 'client.js 没导出 sectionOfField')
  assert.ok(Array.isArray(mod.SECTIONS) && mod.SECTIONS.length >= 20, 'SECTIONS 不足 20 个')
  assert.equal(mod.BANDS.length, 8, 'BANDS 不是 8 个板块')

  // 每个板块各渲染一次，记下每条 [data-hks-path] 落在哪个板块
  const slot = await findBandSlot(D, status)
  const renderedOn = {}
  for (const b of mod.BANDS) {
    const tree = await renderAt(D, status, slot, b.key)
    renderedOn[b.key] = new Set(collect(tree, (n) => n.props && typeof n.props['data-hks-path'] === 'string').map((n) => n.props['data-hks-path']))
  }
  const bandOfSection = (part) => (mod.BANDS.find((b) => b.sections.some((s) => s.key === part)) || {}).key

  const mismatched = []
  for (const f of mod.FIELDS) {
    if (f.readOnly) continue
    const p = f.path.join('.')
    const part = mod.sectionOfField(f)
    if (!part) { mismatched.push(p + '（没有归属分区）'); continue }
    const band = bandOfSection(part)
    if (!band) { mismatched.push(p + ' 的所属分区不在任何板块里：' + part); continue }
    if (!renderedOn[band] || !renderedOn[band].has(p)) {
      const where = mod.BANDS.map((x) => x.key).filter((k) => renderedOn[k].has(p))
      mismatched.push(p + ' 声明在 ' + band + '/' + part + '，实际在 ' + JSON.stringify(where))
    }
  }
  assert.deepEqual(mismatched, [], '搜索跳转会跳到空板块的字段：\n' + mismatched.join('\n'))

  // 「楼中楼」这条最典型：搜得到、切到 互动 → 被动互动、那张卡里真的画着那一行
  const row = mod.matchFields(mod.FIELDS, '楼中楼', 20).find((h) => h.field.path.join('.') === 'listen.replies.onComment')
  assert.ok(row, '「楼中楼」应该命中 listen.replies.onComment')
  const part = mod.sectionOfField(row.field)
  assert.equal(part, 'interaction.passive', '楼中楼那一项现在住在「互动 · 被动互动」')
  assert.equal(bandOfSection(part), 'interaction', '「被动互动」属于互动板块')
  assert.ok(renderedOn['interaction'].has('listen.replies.onComment'), '互动板块里没画出楼中楼那一行')
  assert.equal(mod.SECTIONS.find((x) => x.key === part).name, '被动互动')
})

test('必做步骤缺一项时状态条会标红', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: false }, aiReady: false, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: false, hasSession: false } }
  const { mod, React } = await loadClient({ 0: D, 1: status })
  React.__reset()
  const tree = expand(React.createElement(mod.HykbScrollSection, {}))
  const dots = collect(tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className === 'hks-dot')
    .map((n) => n.props['data-s'])
  assert.ok(dots.includes('bad'), '未登录 / 未接 AI 时应该有红灯')
  const all = texts(tree).join(' ')
  assert.ok(all.includes('未登录') && all.includes('未配置'), '状态文字不对')
  assert.ok(all.includes('宿主无会话能力'), '没有会话能力时应该显式提示')
})

test('收尾只有保存状态、没有保存按钮（改动仍会自动保存）', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  const { mod, React } = await loadClient({ 0: D, 1: status })
  React.__reset()
  const tree = expand(React.createElement(mod.HykbScrollSection, {}))

  // 用户要求去掉页尾那颗「保存」按钮：只剩状态行，改动照样自动存
  const saveBtns = collect(tree, (n) => n.type === 'button' && texts(n).join('').trim() === '保存')
  assert.equal(saveBtns.length, 0, '页尾不该再有保存按钮')
  assert.equal(collect(tree, (n) => n.props && n.props.className === 'hks-bar').length, 0, '浮动保存条不该存在')

  const rows = collect(tree, (n) => n.props && n.props.className === 'hks-saverow')
  assert.equal(rows.length, 1, '应该有一行保存状态')
  assert.match(texts(rows[0]).join(''), /自动保存/, '仍要说明改动会自动存')
})

test('账号 / 云同步 / 云备份 合成一块：未登录也看得见三个入口', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: false }, aiReady: false, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: false, hasSession: false } }
  const { mod, React } = await loadClient({ 0: D, 1: status })
  React.__reset()
  const tree = expand(React.createElement(mod.HykbScrollSection, {}))
  const all = texts(tree).join(' ')

  // 一个区域：账号 + 云同步 + 云备份（用户要求合并，不许再拆成两块）
  const bars = collect(tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('hks-acctbar'))
  assert.equal(bars.length, 1, '账号区域应该只有一块')
  for (const t of ['快爆Pro账号', '云同步', '云备份', '登录后才能选本机角色、手动同步。', '登录后才能上传 / 下载方案。']) {
    assert.ok(all.includes(t), '缺少：' + t)
  }
  assert.ok(!/undefined|NaN|\[object Object\]/.test(all), '文本里漏出了脏值')
})

test('点一下开关就自动 POST 配置，不用再点保存', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, opt) => {
    const method = (opt && opt.method) || 'GET'
    calls.push({ url, method, body: opt && opt.body })
    const payload = String(url).endsWith('/status') ? status : { ok: true, config: D }
    return { json: async () => payload }
  }
  try {
    const tree = await renderBand(D, status, 'auto')
    const switches = collect(tree, (n) => n.type === 'button' && n.props.role === 'switch')
    assert.ok(switches.length > 0, '页面上应该有关关')
    switches[0].props.onClick()
    assert.equal(calls.length, 0, '点完不该立刻发请求，要先去抖')
    await new Promise((r) => setTimeout(r, 500))
    const posts = calls.filter((c) => c.method === 'POST' && String(c.url).endsWith('/settings'))
    assert.equal(posts.length, 1, '去抖结束后应该自动提交一次配置')
    assert.ok(JSON.parse(posts[0].body).config, 'POST 体里应该带整份配置')
  } finally {
    globalThis.fetch = realFetch
  }
})


test('卡片不再标注词元消耗', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  // 一级拍平后一屏只有一张卡：逐页签扫一遍，等于把全部卡片都看一遍
  const { mod } = await loadClient({ 0: D, 1: status })
  const trees = []
  for (const t of mod.SECTIONS) trees.push(await renderBand(D, status, t.key))
  const tree = trees

  const cards = trees.flatMap((t) => collect(t, (n) => n.props && n.props.className === 'hks-card'))
  const costCards = []
  for (const c of cards) {
    const h4 = collect(c, (n) => n.type === 'h4')
    if (!h4.length) continue
    const icons = collect(h4[0], (n) => n.props && n.props['aria-label'] === '此功能消耗词元。')
    // 裸 ⓘ 会把自己的字形 "i" 算进 h4 文本，徽章文字也在里面：先剥徽章，再剥 ⓘ 字形
    if (icons.length) costCards.push(texts(h4[0]).join('').replace(/(已接|开)$/, '').replace(/i$/, ''))
  }
  assert.deepEqual(costCards, [], '用户要求去掉「此功能消耗词元」提示，任何卡片都不该再带')

  // 文字只在气泡里，不占版面：卡片标题行本身不该出现这句话
  const heads = trees.flatMap((t) => collect(t, (n) => n.type === 'h4')).map((n) => texts(n).join(''))
  assert.ok(heads.every((t) => !t.includes('此功能消耗词元。')), '标题行不该把这句话画出来')
})


test('创作/官方不回复 + 抖动 + 浏览记录 都真的画出来了', async () => {
  const D = await defaults()
  // 这些控件住在卡片④/⑤的正文里：卡片的约定是「开关关着就不渲染正文」，所以要先把两个开关打开
  D.listen = { ...(D.listen || {}), enabled: true }
  D.browse = { ...(D.browse || {}), enabled: true }
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: true }, browse: { enabled: true, hasSession: true } }
  // 这些控件分住三个板块：互动（被动互动里的小标题「不接话」+ 扫描抖动）/ 刷论坛（刷帖抖动 + 游戏评价）/ 运行（浏览记录）
  const interTree = await renderBand(D, status, 'interaction')
  const reply = texts(interTree).join(' ')
  for (const t of ['精华帖不接话', '官方发布不接话', '长文投稿不接话', '官方白名单', '官方黑名单']) {
    assert.ok(reply.includes(t), '缺少控件：' + t)
  }
  // 「不接话」从独立分区卡降级成「被动互动」卡里的 hks-h4 小标题
  const passiveCard = collect(interTree, (n) => n.props && n.props.className === 'hks-card')
    .find((c) => c.props['data-hks-part'] === 'interaction.passive')
  assert.ok(passiveCard, '缺少「被动互动」分区卡')
  const h4s = collect(passiveCard, (n) => n.props && n.props.className === 'hks-h4').map((n) => texts(n).join(''))
  assert.deepEqual(h4s, ['扫描节奏', '通知源', '不接话', '其他设置'], '被动互动卡的小标题分组不对：' + h4s.join(','))
  assert.ok(reply.includes('扫描抖动（±秒）'), '回帖轮的抖动字段没渲染（tier-1 字段漏了？）')

  const feed = texts(await renderBand(D, status, 'browse')).join(' ')
  assert.ok(feed.includes('刷帖抖动（±秒）'), '刷帖轮的抖动字段没渲染')

  assert.ok(texts(await renderBand(D, status, 'run')).join(' ').includes('浏览记录'), '缺少浏览记录卡片')

  const gamesCard = collect(await renderBand(D, status, 'browse'), (n) => n.props && n.props.className === 'hks-card')
    .find((c) => c.props['data-hks-part'] === 'browse.games')
  assert.ok(gamesCard, '缺少「游戏评价」分区卡')
  const games = texts(gamesCard).join(' ')
  assert.ok(games.includes('只读'), '游戏评价卡应该说清是只读的')
  // games 默认关着 → 只留开关和说明，不展开榜单/清单
  assert.ok(!games.includes('从哪个榜单挑'), 'games 关着时不该展开榜单选择')
})

test('个性化题材的选项与 config.mjs 的 INTEREST_TAGS 逐字一致', async () => {
  const { mod } = await loadClient()
  const cfgMod = await import(pathToFileURL(path.join(HERE, '..', 'tools', 'lib', 'config.mjs')).href)
  const field = mod.FIELDS.find((f) => f.path.join('.') === 'browse.interests.tags')
  assert.ok(field, 'FIELDS 里没有个性化题材这一项')
  // 浏览器半边不能 import 工具链，清单是抄的一份 ⇒ 这里对账，抄漏了立刻红
  assert.deepEqual(field.opts, cfgMod.INTEREST_TAGS,
    'client.js 的题材清单与 tools/lib/config.mjs 的 INTEREST_TAGS 不一致')
})

test('「回复我的」四类开关都在「互动 · 被动互动」里，纯文本 @ 那一组已经不在', async () => {
  const D = await defaults()
  D.listen = { ...(D.listen || {}), enabled: true }
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: true }, browse: { enabled: false, hasSession: true } }
  const all = texts(await renderBand(D, status, 'interaction')).join(' ')
  // 「回复我的」这一路的五颗开关：卡里用的还是原来那三颗（被动互动 / 在帖子下互动 / 在楼中楼里互动）
  // 加新补的「有人回你的回帖时接话」与处理窗口，写的是 listen.replies.* 同一组键
  for (const t of ['被动互动', '在帖子下互动', '在楼中楼里互动', '有人回你的回帖时接话', '只处理多久内的通知（分钟）']) {
    assert.ok(all.includes(t), '缺少控件：' + t)
  }
  // 纯文本 @ 那一组（「怎么算 @ 我」三选一 / 扫我参与过的帖 / 每轮最多扫几帖）整体删除
  for (const gone of ['怎么算 @ 我', '扫我参与过的帖，认纯文本 @', '每轮最多扫几帖', '互动需@']) {
    assert.ok(!all.includes(gone), '不该再出现的控件：' + gone)
  }
  assert.ok(!/undefined|NaN/.test(all), '漏出了 undefined / NaN')
})

test('打开游戏评价后才展开榜单 / 清单 / 试读按钮', async () => {
  const D = await defaults()
  D.browse = { ...(D.browse || {}), enabled: true }
  D.games = { ...(D.games || {}), enabled: true }
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  const all = texts(await renderBand(D, status, 'browse')).join(' ')
  for (const t of ['从哪个榜单挑', '指定游戏 id', '每轮看几个游戏', '试读一批评价']) {
    assert.ok(all.includes(t), '缺少控件：' + t)
  }
  assert.ok(!/undefined|NaN/.test(all), '展开后漏出了 undefined / NaN')
})

test('互动卡：主动 / 被动 / 名单 三段都在，只有「主动」里的「发帖」是只读镜像', async () => {
  const D = await defaults()
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  // 互动板块同屏四张分区卡：主动 / 被动互动 / 创作内容 / 名单
  const tree = await renderBand(D, status, 'interaction')
  const cards = collect(tree, (n) => n.props && n.props.className === 'hks-card' && n.props['data-hks-sec'] === 'interaction')
  assert.equal(cards.length, 4, '互动板块应该有 4 张分区卡，实际：' + cards.length)
  const byTab = {}
  for (const c of cards) byTab[c.props['data-hks-part']] = texts(c).join(' ')
  assert.deepEqual(Object.keys(byTab), ['interaction.active', 'interaction.passive', 'interaction.content', 'interaction.lists'])

  for (const s of ['主动', '发帖', '发回帖', '遇到有价值内容时@你', '场景：发日报']) {
    assert.ok(byTab['interaction.active'].includes(s), '主动页缺一行：' + s)
  }
  for (const s of ['被动互动', '在帖子下互动', '在楼中楼里互动', '有人回你的回帖时接话',
    '扫描间隔（秒）', '全天扫', '通知源', '不接话', '其他设置']) {
    assert.ok(byTab['interaction.passive'].includes(s), '被动互动页缺一行：' + s)
  }
  for (const s of ['创作内容', '内容类型']) {
    assert.ok(byTab['interaction.content'].includes(s), '创作内容页缺一行：' + s)
  }
  for (const s of ['名单', '论坛', '账号']) {
    assert.ok(byTab['interaction.lists'].includes(s), '名单页缺一行：' + s)
  }
  for (const bad of ['undefined', 'NaN', '[object Object]']) {
    assert.ok(!Object.values(byTab).join(' ').includes(bad), '互动卡文本里漏出了 ' + bad)
  }

  // 「发帖」是唯一的只读开关：四页合起来正好一颗
  const sws = cards.flatMap((c) => collect(c, (n) => n.props && n.props.className === 'hks-sw'))
  assert.ok(sws.length >= 6, '开关数量不对：' + sws.length)
  assert.equal(sws.filter((n) => n.props.disabled === true).length, 1, '互动板块里只有「发帖」该是只读镜像')
})

test('接上 AI 卡里有「从 DSH 一键填入」这一行，且不把密钥画到页面上', async () => {
  const D = await defaults()
  // 掩码长度跟着真实密钥走：这里塞一把 35 位的，页面只应看到点数，看不到明文
  const SECRET = 'sk-' + 'x'.repeat(32)
  D.ai = { ...(D.ai || {}), baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKey: '•'.repeat(SECRET.length) }
  const status = { ok: true, credentials: { present: true, uid: '1', nickname: 'n', hasPauth: true }, aiReady: true, traffic: { readHour: 0, readDay: 0, writeHour: 0, writeDay: 0 }, listen: { running: false }, browse: { enabled: true, hasSession: true } }
  // 「从 DSH 一键填入」住在「基础模型」那一页；密钥输入框也在那一页
  const tree = await renderBand(D, status, 'ai')
  const card = collect(tree, (n) => n.props && n.props.className === 'hks-card' && n.props['data-hks-sec'] === 'ai')[0]
  assert.ok(card, '接上 AI 卡没渲染出来')
  const all = texts(card).join(' ')
  assert.ok(all.includes('从 DSH 一键填入'), '缺「从 DSH 一键填入」这一行')
  // 静态渲染里 useEffect 不会跑，所以停在「正在读」这一态 —— 有个明确的加载态，不是空白
  assert.ok(all.includes('正在读 DSH 配置') || all.includes('没在 DSH 里读到'), '缺加载态 / 空态提示')

  // 密钥输入框的值必须是纯点串，且点数 = 真实长度
  const inputs = collect(card, (n) => n.type === 'input' && n.props && n.props.type === 'password')
  assert.ok(inputs.length >= 1, 'AI 卡里应该至少有一个密钥输入框')
  const keyBox = inputs.find((n) => String(n.props.value || '').startsWith('•'))
  assert.ok(keyBox, '主密钥输入框里应该放掩码')
  assert.equal(String(keyBox.props.value).length, SECRET.length, '掩码点数应等于真实密钥长度')
  assert.ok(!all.includes(SECRET), '明文密钥漏进页面文本了')
})


