/**
 * 从 DSH 自己的配置里找「能直接用的模型线路」：请求地址 + 密钥 + 模型。
 *
 * 为什么要有这一层：设置页的「基础模型」要填三样（接口地址 / 模型 / 密钥），
 * 而 DSH 里这三样其实早就配好了 —— 用户要么去 DSH 设置里翻一遍再手抄，
 * 要么干脆配错。这里直接从磁盘上读，让他点一下就把地址和密钥搬过来。
 *
 * 读的是两份文件（都只读，不写 DSH 的东西）：
 *   ~/.dsh/.credentials.yaml                     refs: 里的 NAME: 密钥
 *   ~/.dsh/profiles/<profile>/{cordis.yml,*.patch.yml}   插件配置里的 providers:
 *
 * 关键约定：
 *   · 密钥只在这一层被读出来，调用方（路由）负责直接写进 ~/.hykb-ai/ai-key，
 *     永远不进 HTTP 响应 —— 页面只显示「密钥 35 位」。
 *   · 不认识的 YAML 写法一律跳过，不猜、不报错：宁少一条候选，也不给出一条错的。
 *   · 这里只做「发现」，不做「判断能不能用」：破甲判定在 safety.mjs，
 *     保存闸在 /settings 那一侧，两边都还会再拦一次。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** DSH 家目录。与 paths.mjs 同一个口径（DSH_HOME 优先），但不引它，避免测试里互相牵连。 */
export function dshHome(home) {
  return String(home || process.env.DSH_HOME || path.join(process.env.USERPROFILE || os.homedir(), '.dsh'))
}

const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch { return '' }
}
const indentOf = (line) => (String(line).match(/^\s*/) || [''])[0].length
const isSkippable = (line) => !String(line).trim() || /^\s*#/.test(line)

/**
 * YAML 标量取值：去引号、去行尾注释。
 * 只处理这些配置文件里真实出现的写法（纯量 + 单/双引号），不实现完整 YAML。
 */
export function scalar(raw) {
  let v = String(raw ?? '').trim()
  if (!v) return ''
  // 引号包起来的原样保留内部内容（内部可能有 # 或空格）
  const q = v.match(/^(['"])([\s\S]*)\1\s*(?:#.*)?$/)
  if (q) return q[2].trim()
  v = v.replace(/\s+#.*$/, '').trim()
  return v
}

/**
 * 读 .credentials.yaml 的 refs 段：{ NAME: 密钥 }。
 * 只认顶格 `refs:` 下面第一层（两个空格的键）；records: 那些是登录凭据，不是模型密钥。
 */
export function parseCredentials(text) {
  const refs = {}
  const lines = String(text || '').split(/\r?\n/)
  let inside = false
  let keyIndent = -1
  for (const line of lines) {
    if (!inside) {
      if (/^refs\s*:\s*$/.test(line)) { inside = true; keyIndent = -1 }
      continue
    }
    if (isSkippable(line)) continue
    const ind = indentOf(line)
    if (ind === 0) { inside = false; continue }   // 下一个顶格键：refs 段结束
    if (keyIndent < 0) keyIndent = ind
    if (ind !== keyIndent) continue
    const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/)
    if (!m) continue
    const name = m[1]
    const value = scalar(m[2])
    if (name && value) refs[name] = value
  }
  return refs
}

/**
 * 读 providers: 段里每一条线路。
 * 结构就是 DSH 的 @deepseek-ai/dsh-llm-pi-ai 配置：
 *   providers:
 *     xindu:
 *       displayName: 星渡
 *       apiKeyEnv: XINDU_API_KEY
 *       api: openai-responses
 *       baseURL: https://xindu.xyz
 *       models:
 *         - id: deepseek-v4.1-flash
 * @returns {Array<{id,displayName,baseUrl,api,apiKeyEnv,apiKey,models,file}>}
 */
export function parseProviders(text, file = '') {
  const lines = String(text || '').split(/\r?\n/)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*providers\s*:\s*$/.test(lines[i])) continue
    const base = indentOf(lines[i])
    let cur = null
    let childIndent = -1
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (isSkippable(line)) continue
      const ind = indentOf(line)
      if (ind <= base) break
      if (childIndent < 0) childIndent = ind
      if (ind === childIndent) {
        // 一条线路的起点：`名字:`（这一行没有值；有值的单行写法没有 baseURL，用不上）
        const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/)
        if (!m) { cur = null; continue }
        cur = { id: m[1], displayName: '', baseUrl: '', api: '', apiKeyEnv: '', apiKey: '', models: [], file }
        out.push(cur)
        continue
      }
      if (!cur) continue
      let m
      if ((m = line.match(/^\s+(baseURL|baseUrl|base_url|apiBase)\s*:\s*(.*)$/i))) {
        if (!cur.baseUrl) cur.baseUrl = scalar(m[2])
      } else if ((m = line.match(/^\s+api\s*:\s*(.*)$/))) {
        if (!cur.api) cur.api = scalar(m[1])
      } else if ((m = line.match(/^\s+apiKeyEnv\s*:\s*(.*)$/))) {
        if (!cur.apiKeyEnv) cur.apiKeyEnv = scalar(m[1])
      } else if ((m = line.match(/^\s+apiKey\s*:\s*(.*)$/))) {
        if (!cur.apiKey) cur.apiKey = scalar(m[1])
      } else if ((m = line.match(/^\s+displayName\s*:\s*(.*)$/))) {
        if (!cur.displayName) cur.displayName = scalar(m[1])
      } else if ((m = line.match(/^\s+-\s+id\s*:\s*(.*)$/))) {
        const id = scalar(m[1])
        if (id) cur.models.push(id)
      }
    }
  }
  return out
}

/** 读 agent-default-model 插件那条配置里的 provider / model（默认走哪条线路）。 */
export function parseDefaultModel(text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = { provider: '', model: '' }
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*-\s+id\s*:\s*['"]?agent-default-model['"]?\s*$/.test(lines[i])) continue
    const base = indentOf(lines[i])
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (isSkippable(line)) continue
      if (indentOf(line) <= base) break
      let m
      if ((m = line.match(/^\s+provider\s*:\s*(.*)$/))) out.provider = scalar(m[1]) || out.provider
      else if ((m = line.match(/^\s+model\s*:\s*(.*)$/))) out.model = scalar(m[1]) || out.model
    }
    break
  }
  return out
}

/** 列 <home>/profiles/* 下会影响模型线路的配置文件（cordis.yml + 所有 patch）。 */
function profileFiles(root) {
  const dir = path.join(root, 'profiles')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const pdir = path.join(dir, name)
    let files = []
    try { files = fs.readdirSync(pdir) } catch { continue }
    for (const f of files.sort()) {
      // 只认配置本体：cordis.yml / cordis.patch.yml / 任意 *.patch.yml。
      // `cordis.patch.yml.bak-20261030` 这类备份读到的是已经废弃的线路，不读；
      // pnpm-workspace.yaml 那种同目录无关文件也不读。
      if (!/^(cordis|.+\.patch)\.ya?ml$/i.test(f)) continue
      out.push({ profile: name, file: path.join(pdir, f) })
    }
  }
  return out
}

/** apiKeyEnv 可能是 `$X` / `${X}` 写法；也允许直接写环境变量名。 */
function resolveEnvRef(name, refs) {
  const key = String(name || '').trim().replace(/^\$\{?/, '').replace(/\}$/, '')
  if (!key) return ''
  if (refs[key]) return refs[key]
  const env = process.env[key]
  return env ? String(env).trim() : ''
}

/** 这些 api 值算「OpenAI 兼容的 chat/completions」；别的（Responses 等）也能连，只是提示一句。 */
const CHAT_APIS = new Set(['', 'openai', 'openai-chat', 'openai-completion', 'openai-completions', 'chat', 'chat-completions', 'completions', 'openai-compatible'])

export function chatCompat(api) {
  return CHAT_APIS.has(String(api || '').toLowerCase())
}

/**
 * 发现 DSH 里所有「有请求地址」的线路。返回的每一项都带明文密钥（key），
 * 只在服务端内部流转 —— 对外的视图由 publicView() 生成。
 */
export function discover({ home } = {}) {
  const root = dshHome(home)
  const refs = parseCredentials(readText(path.join(root, '.credentials.yaml')))
  const found = []
  let defaultProvider = ''
  let defaultModel = ''

  for (const { profile, file } of profileFiles(root)) {
    const text = readText(file)
    if (!text) continue
    const dm = parseDefaultModel(text)
    if (!defaultProvider && dm.provider) defaultProvider = dm.provider
    if (!defaultModel && dm.model) defaultModel = dm.model
    for (const p of parseProviders(text, file)) {
      const baseUrl = String(p.baseUrl || '').trim()
      if (!baseUrl) continue
      // 密钥两处写法都认：apiKeyEnv 指向凭据库的 ref，或直接把密钥写在 apiKey 里。
      // `${X}` / `$X` 形式一律当「环境变量名」再解析一次。
      let key = p.apiKeyEnv ? resolveEnvRef(p.apiKeyEnv, refs) : ''
      if (!key && p.apiKey) key = /^\$/.test(p.apiKey) ? resolveEnvRef(p.apiKey, refs) : p.apiKey
      found.push({
        id: p.id,
        label: p.displayName || p.id,
        baseUrl,
        api: p.api,
        model: p.models[0] || '',
        models: p.models.slice(0, 40),
        key,
        keyRef: p.apiKeyEnv || '',
        profile,
        source: 'DSH 插件配置（' + profile + '）',
      })
    }
  }

  // DSH 内置的 DeepSeek：不走 providers 配置，密钥在凭据库 refs.DEEPSEEK_API_KEY。
  // 这一条几乎人人都有，且是「官方 chat/completions」，所以补一条候选，而不是让用户自己去抄。
  if (refs.DEEPSEEK_API_KEY && !found.some((x) => /api\.deepseek\.com/i.test(x.baseUrl))) {
    const isDeepseekDefault = /^deepseek/i.test(defaultProvider)
    found.push({
      id: 'deepseek-official',
      label: 'DeepSeek 官方（DSH 凭据）',
      baseUrl: 'https://api.deepseek.com/v1',
      api: 'openai-chat',
      model: isDeepseekDefault ? defaultModel : 'deepseek-flash',
      models: isDeepseekDefault && defaultModel ? [defaultModel] : ['deepseek-flash'],
      key: refs.DEEPSEEK_API_KEY,
      keyRef: 'DEEPSEEK_API_KEY',
      profile: '',
      source: 'DSH 凭据 DEEPSEEK_API_KEY',
      // DSH 默认走的就是 deepseek-account，这条就是它 —— 标成默认，设置页会排在第一位
      isDefault: isDeepseekDefault,
    })
  }

  // 去重：同一个 id + 同一个地址出现在多个 profile 里时留第一条（profile 名按字母序）
  const seen = new Set()
  const list = []
  for (const c of found) {
    const k = c.id + '|' + c.baseUrl
    if (seen.has(k)) continue
    seen.add(k)
    list.push({ ...c, isDefault: !!c.isDefault || (!!defaultProvider && c.id === defaultProvider) })
  }
  /* 排序 = 设置页的推荐顺序：默认线路 > 有密钥且是 chat 接口 > 只是有密钥 > 其余。
     同分保持读到的顺序（Array.sort 在 Node 里是稳定排序）。 */
  const rank = (c) => (c.isDefault ? 3 : 0) + (c.key ? (chatCompat(c.api) ? 2 : 1) : 0)
  list.sort((a, b) => rank(b) - rank(a))
  return { home: root, defaultProvider, defaultModel, candidates: list, credentialNames: Object.keys(refs).sort() }
}

/**
 * 对外视图：抹掉密钥，只留「有没有 + 多少位」。
 * 位数不是秘密，但它是设置页那把锁的「点数」—— 页面上显示几个点就代表真实几个字符。
 */
export function publicView(scan) {
  const s = scan || { home: '', candidates: [] }
  return {
    home: s.home,
    defaultProvider: s.defaultProvider || '',
    defaultModel: s.defaultModel || '',
    candidates: (Array.isArray(s.candidates) ? s.candidates : []).map((c) => ({
      id: c.id,
      label: c.label,
      baseUrl: c.baseUrl,
      api: c.api || '',
      chatCompat: chatCompat(c.api),
      model: c.model || '',
      models: Array.isArray(c.models) ? c.models : [],
      hasKey: !!c.key,
      keyLen: String(c.key || '').length,
      keyRef: c.keyRef || '',
      profile: c.profile || '',
      source: c.source || '',
      isDefault: !!c.isDefault,
    })),
    credentialNames: Array.isArray(s.credentialNames) ? s.credentialNames : [],
  }
}

/** 按 id 取一条候选（带密钥）。找不到返回 null。 */
export function candidate(scan, id) {
  const want = String(id || '').trim()
  if (!want) return null
  return (scan?.candidates || []).find((c) => c.id === want) || null
}
