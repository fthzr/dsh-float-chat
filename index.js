import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const name = 'draft-window'
export const inject = ['agents', 'agentPresets', 'llm', 'agentDefaultModel', 'workspaceRegistry', 'webServer']

const ROUTE = '/plugins/draft-window/api'
const PRESET_ID = 'standard'
const ALLOWED_TOOLS = ['web_search', 'web_fetch']
const FALLBACK_SELECTION = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
const MAX_BODY_BYTES = 80 * 1024 * 1024
const MAX_IMAGE_COUNT = 8
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_MESSAGE_IMAGE_BYTES = 40 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_TEXT = 60000
const MAX_TOOL_TEXT = 4000
const MAX_ITEMS = 200
const MIN_W = 340
const MIN_H = 240
const STATE_VERSION = 2
const FONT_MIN = 11
const FONT_MAX = 18
const FONT_DEFAULT = 13
const DEFAULT_WINDOW = { x: null, y: null, w: 500, h: 640, collapsed: true }
const MAX_FILE_RESULTS = 20
const MAX_FILE_INDEX_ENTRIES = 15000
const FILE_INDEX_TTL_MS = 30000
const MAX_REF_FILES = 8
const MAX_FILE_CHARS = 24000
const MAX_TOTAL_FILE_CHARS = 48000
const MAX_DIR_ENTRIES = 80
const MAX_FILE_READ_BYTES = 256 * 1024
const MAX_SKILL_RESULTS = 30
const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
])
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.heic',
  '.pdf', '.zip', '.gz', '.tgz', '.tar', '.rar', '.7z', '.bz2', '.xz',
  '.exe', '.dll', '.dylib', '.so', '.bin', '.asar', '.wasm', '.node',
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.mp4', '.mov', '.avi', '.mkv', '.webm',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.ttf', '.otf', '.woff', '.woff2',
  '.sqlite', '.db', '.pyc', '.class', '.o', '.a',
])
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SKILL_GESTURE_RE = /(?:^|[\s\u4e00-\u9fff])\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|[\s\u4e00-\u9fff，。！？；：、)）\]】"'`,;])/g
const AT_MENTION_RE = /(?:^|[\s(（\[【,;，；:：。！？、\u4e00-\u9fff])(?:@"([^"\r\n]+)"|@([^\s)）\]】"'`,;，；：。！？、]+))/g
const PERSONA_TEXT = [
  '你正在一个悬浮草稿窗里和用户对话。这是一个轻量、快速的临时问答窗口：直接回答问题，保持简洁；除非用户明确要求，不要展开长篇大论。',
  '你没有本地文件工具、不能写文件、不能执行命令，只保留联网检索工具；需要查资料时直接使用联网工具。',
  '当用户消息里通过 @路径 引用文件时，系统会把只读文本摘录附带在 <referenced_files> 消息里，请直接基于附带内容作答，不要声称读取了未附带或被截断的部分。',
  '当且仅当用户通过 /技能名 明确启用某个技能时，系统会把该技能说明附带在 <skill_content> 消息里；仅在当前问题确实适用时按技能指引处理，若无关请正常回答、不要强行套用。未由用户启用的技能不要使用。',
].join('')

const runtime = {
  ctx: null,
  state: {
    version: STATE_VERSION,
    window: { ...DEFAULT_WINDOW },
    tabs: [],
    activeId: null,
    drafts: [],
    ui: { fontSize: FONT_DEFAULT },
  },
  draftsById: new Map(),
  runs: new Map(),
  bySession: new Map(),
  ready: null,
  saveTimer: null,
  saveChain: Promise.resolve(),
  fileIndexes: new Map(),
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function messageOf(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

function httpError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

function clamp(value, low, high) {
  return Math.min(Math.max(value, low), Math.max(low, high))
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function truncate(text, limit) {
  if (typeof text !== 'string') return ''
  return text.length > limit ? text.slice(0, limit) : text
}

function errorText(error) {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const message = typeof error.message === 'string' ? error.message : ''
    const code = typeof error.code === 'string' ? error.code : ''
    if (message && code && code !== 'UNKNOWN') return message + '（' + code + '）'
    if (message) return message
    if (code) return code
    try { return JSON.stringify(error) } catch { return String(error) }
  }
  return String(error)
}

function deriveTitle(text) {
  const line = String(text).split(/\r?\n/).map((part) => part.trim()).find(Boolean) || ''
  if (!line) return ''
  return line.length > 16 ? line.slice(0, 16) + '…' : line
}

function normalizeImageParts(input) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw httpError(400, 'BAD_IMAGES', '图片数据格式不对')
  if (input.length === 0) return []
  if (input.length > MAX_IMAGE_COUNT) throw httpError(400, 'TOO_MANY_IMAGES', '一条消息最多附带 ' + MAX_IMAGE_COUNT + ' 张图片')
  const parts = []
  let totalBytes = 0
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') throw httpError(400, 'BAD_IMAGES', '图片数据格式不对')
    let mediaType = typeof raw.mediaType === 'string' ? raw.mediaType.toLowerCase() : ''
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg'
    if (!IMAGE_TYPES.has(mediaType)) throw httpError(400, 'BAD_IMAGE_TYPE', '只支持 PNG / JPEG / WebP / GIF 图片')
    const data = typeof raw.data === 'string' ? raw.data.trim() : ''
    if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw httpError(400, 'BAD_IMAGE_DATA', '图片数据不是合法的 base64')
    }
    const bytes = Buffer.from(data, 'base64').length
    if (bytes <= 0) throw httpError(400, 'BAD_IMAGE_DATA', '图片数据为空')
    if (bytes > MAX_IMAGE_BYTES) throw httpError(413, 'IMAGE_TOO_LARGE', '单张图片不能超过 ' + Math.round(MAX_IMAGE_BYTES / 1024 / 1024) + 'MB')
    totalBytes += bytes
    if (totalBytes > MAX_MESSAGE_IMAGE_BYTES) {
      throw httpError(413, 'IMAGES_TOO_LARGE', '一条消息里的图片总大小不能超过 ' + Math.round(MAX_MESSAGE_IMAGE_BYTES / 1024 / 1024) + 'MB')
    }
    const part = { type: 'image', mediaType, data }
    if (typeof raw.name === 'string' && raw.name.trim()) part.name = raw.name.trim().slice(0, 120)
    parts.push(part)
  }
  return parts
}

function imagesFromContent(content) {
  if (!Array.isArray(content)) return []
  const refs = []
  for (const block of content) {
    if (block && block.type === 'image' && block.attachment && typeof block.attachment === 'object') refs.push(block.attachment)
  }
  return refs
}

async function checkImageModelSupport(selection) {
  if (!selection || !selection.provider || !selection.model) return
  let info = null
  try {
    info = await runtime.ctx.llm.resolveModelInfo(selection.provider, selection.model)
  } catch {
    return
  }
  const mods = info && info.inputModalities
  if (Array.isArray(mods) && !mods.includes('image')) {
    throw httpError(400, 'IMAGE_NOT_SUPPORTED', '当前模型不支持图片输入，请换一个支持图片的模型再发')
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'BODY_TOO_LARGE', '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw httpError(400, 'BAD_JSON', '请求体不是合法 JSON')
  }
}

// ---------------------------------------------------------------------------
// state persistence
// ---------------------------------------------------------------------------

function stateDir() {
  let base = null
  try {
    const profile = runtime.ctx && typeof runtime.ctx.get === 'function' ? runtime.ctx.get('profileContext') : undefined
    if (profile && typeof profile.dir === 'string' && profile.dir) base = profile.dir
  } catch {}
  if (!base && typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR) base = process.env.DSH_PROFILE_DIR
  if (!base) base = join(homedir(), '.dsh')
  return join(base, 'draft-window')
}

function stateFile() {
  return join(stateDir(), 'state.json')
}

function normalizeSelection(selection) {
  if (!selection || typeof selection !== 'object') return null
  if (typeof selection.provider !== 'string' || !selection.provider) return null
  if (typeof selection.model !== 'string' || !selection.model) return null
  const out = { provider: selection.provider, model: selection.model }
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) out.reasoningEffort = selection.reasoningEffort
  return out
}

function normalizeSkillList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (!name || !SKILL_NAME_RE.test(name) || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

function normalizeDraft(item) {
  if (!item || typeof item !== 'object') return null
  if (typeof item.id !== 'string' || !item.id) return null
  if (typeof item.sessionId !== 'string' || !item.sessionId) return null
  const now = Date.now()
  const title = typeof item.title === 'string' && item.title ? item.title : '草稿'
  const hasMessages = typeof item.hasMessages === 'boolean'
    ? item.hasMessages
    : !/^草稿(?: \d+)?$/.test(title)
  return {
    id: item.id,
    sessionId: item.sessionId,
    title,
    createdAt: Number.isFinite(item.createdAt) ? item.createdAt : now,
    updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : now,
    selection: normalizeSelection(item.selection),
    activatedSkills: normalizeSkillList(item.activatedSkills),
    hasMessages,
  }
}

function normalizeRect(value, fallback) {
  const out = { ...fallback }
  if (value && typeof value === 'object') {
    if (Number.isFinite(value.x)) out.x = Math.round(value.x)
    if (Number.isFinite(value.y)) out.y = Math.round(value.y)
    if (Number.isFinite(value.w)) out.w = Math.round(value.w)
    if (Number.isFinite(value.h)) out.h = Math.round(value.h)
    if (value.collapsed === true) out.collapsed = true
    if (value.collapsed === false) out.collapsed = false
  }
  return out
}

async function loadState() {
  let raw
  try {
    raw = await readFile(stateFile(), 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return
    throw error
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return }
  if (!parsed || typeof parsed !== 'object') return

  let drafts = []
  let tabIds = []
  let activeId = null
  let win = { ...DEFAULT_WINDOW }
  let fontSize = FONT_DEFAULT
  if (parsed.ui && typeof parsed.ui === 'object' && Number.isFinite(parsed.ui.fontSize)) {
    fontSize = clamp(Math.round(parsed.ui.fontSize), FONT_MIN, FONT_MAX)
  }

  if (Array.isArray(parsed.drafts)) {
    for (const item of parsed.drafts) {
      const draft = normalizeDraft(item)
      if (draft) drafts.push(draft)
    }
    if (Array.isArray(parsed.tabs)) {
      tabIds = parsed.tabs.filter((id) => typeof id === 'string' && id)
    }
    if (typeof parsed.activeId === 'string' && parsed.activeId) activeId = parsed.activeId
    win = normalizeRect(parsed.window, DEFAULT_WINDOW)
  } else if (Array.isArray(parsed.windows)) {
    // legacy single-window-per-conversation layout: fold windows into tabs of one window
    const now = Date.now()
    let rect = null
    let allCollapsed = parsed.windows.length > 0
    for (const item of parsed.windows) {
      if (!item || typeof item !== 'object') continue
      const draft = normalizeDraft({
        id: item.id,
        sessionId: item.sessionId,
        title: item.title,
        createdAt: now,
        updatedAt: now,
        selection: item.selection,
      })
      if (!draft) continue
      drafts.push(draft)
      if (!rect && Number.isFinite(item.x) && Number.isFinite(item.y)) {
        rect = { x: item.x, y: item.y, w: item.w, h: item.h }
      }
      if (item.collapsed !== true) allCollapsed = false
    }
    tabIds = drafts.map((draft) => draft.id)
    activeId = tabIds[0] || null
    if (rect) win = normalizeRect({ ...rect, collapsed: allCollapsed }, DEFAULT_WINDOW)
  } else {
    return
  }

  // drop duplicates and keep tab order tidy
  const seen = new Set()
  drafts = drafts.filter((draft) => {
    if (seen.has(draft.id)) return false
    seen.add(draft.id)
    return true
  })
  const known = new Set(drafts.map((draft) => draft.id))
  const seenTabs = new Set()
  tabIds = tabIds.filter((id) => {
    if (!known.has(id) || seenTabs.has(id)) return false
    seenTabs.add(id)
    return true
  })
  if (!activeId || !tabIds.includes(activeId)) activeId = tabIds[0] || null

  runtime.state.version = STATE_VERSION
  runtime.state.window = win
  runtime.state.tabs = tabIds
  runtime.state.activeId = activeId
  runtime.state.drafts = drafts
  runtime.state.ui = { fontSize }
  runtime.draftsById.clear()
  for (const draft of drafts) runtime.draftsById.set(draft.id, draft)
}

async function writeStateFile() {
  const file = stateFile()
  await mkdir(dirname(file), { recursive: true })
  const data = JSON.stringify({
    version: STATE_VERSION,
    window: runtime.state.window,
    tabs: runtime.state.tabs,
    activeId: runtime.state.activeId,
    drafts: runtime.state.drafts,
    ui: runtime.state.ui,
  }, null, 2)
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, data, 'utf8')
  await rename(tmp, file)
}

function enqueuePersist() {
  runtime.saveChain = runtime.saveChain
    .then(() => writeStateFile())
    .catch((error) => {
      try { runtime.ctx.logger.warn('[draft-window] 保存状态失败：' + messageOf(error)) } catch {}
    })
  return runtime.saveChain
}

function saveSoon() {
  if (runtime.saveTimer) return
  runtime.saveTimer = setTimeout(() => {
    runtime.saveTimer = null
    void enqueuePersist()
  }, 200)
}

// ---------------------------------------------------------------------------
// per-draft runtime (agent handle + rendered transcript cache)
// ---------------------------------------------------------------------------

function ensureRuntime(record) {
  let rt = runtime.runs.get(record.id)
  if (!rt) {
    rt = {
      rec: record,
      handle: null,
      agent: null,
      session: null,
      attached: false,
      loading: null,
      items: [],
      version: 0,
      stream: null,
      activity: null,
      status: 'idle',
      error: null,
      busy: false,
      replaying: false,
      lastMainCwd: null,
      pendingInjections: [],
      pendingSkillPolicy: false,
      pendingDeactivated: new Set(),
      selectionState: { current: normalizeSelection(record.selection) },
    }
    runtime.runs.set(record.id, rt)
  }
  return rt
}

function runtimeOf(record) {
  return runtime.runs.get(record.id) || null
}

function requireDraft(id) {
  const record = typeof id === 'string' ? runtime.draftsById.get(id) : undefined
  if (!record) throw httpError(404, 'DRAFT_NOT_FOUND', '找不到这个草稿对话')
  return record
}

function trimItems(rt) {
  if (rt.items.length > MAX_ITEMS) rt.items = rt.items.slice(-MAX_ITEMS)
}

function bump(rt) {
  rt.version += 1
  trimItems(rt)
}

// ---------------------------------------------------------------------------
// live activity (what the agent is doing right now)
// ---------------------------------------------------------------------------

function setActivity(rt, kind, name) {
  const label = typeof name === 'string' ? name.trim() : ''
  const prev = rt.activity
  if (prev && prev.kind === kind) {
    const prevName = prev.name || ''
    if (prevName === label) return false
    if (!prevName && label) { prev.name = label; return true }
    if (prevName && !label) return false
  }
  const next = { kind, since: Date.now() }
  if (label) next.name = label
  rt.activity = next
  return true
}

function clearActivity(rt) {
  if (!rt.activity) return false
  rt.activity = null
  return true
}

function pendingToolName(rt) {
  for (let i = rt.items.length - 1; i >= 0; i--) {
    const item = rt.items[i]
    if (!item) continue
    if (item.kind === 'tool') {
      if (item.pending) return item.name || '工具'
      return ''
    }
    if (item.kind === 'assistant' || item.kind === 'user') return ''
  }
  return ''
}

function pushItem(rt, item) {
  rt.items.push(item)
  trimItems(rt)
}

function currentSelection(record) {
  return normalizeSelection(record.selection)
}

function defaultSelection() {
  try {
    const current = runtime.ctx.agentDefaultModel.currentSelection()
    const normalized = normalizeSelection(current)
    if (normalized) return normalized
  } catch {}
  return { ...FALLBACK_SELECTION }
}

function toAgentOptions(selection) {
  const options = { provider: selection.provider, model: selection.model }
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) options.reasoningEffort = selection.reasoningEffort
  return options
}

function makeSetup() {
  return async (agentCtx) => {
    await runtime.ctx.agentPresets.mount(agentCtx, PRESET_ID)
    agentCtx.systemPrompt.section({
      name: 'deployment:persona-prefix',
      order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: PERSONA_TEXT,
      interpolate: false,
      complete: true,
    })
    agentCtx.systemPrompt.suppressRuntimeContext()
    agentCtx.tools.restrict({ allow: ALLOWED_TOOLS })
    agentCtx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const sessionId = agent && agent.session && typeof agent.session.id === 'string' ? agent.session.id : ''
      const rt = sessionId ? runtime.bySession.get(sessionId) : undefined
      if (!rt) return decision
      const hasUserMessage = Array.isArray(messages) && messages.some((msg) => msg && msg.source && msg.source.kind === 'user')
      if (!hasUserMessage) return decision
      const extra = await collectPreStepInjections(rt, agent, decision.messages, signal)
      if (extra.length === 0) return decision
      return {
        ...decision,
        messages: [...decision.messages, ...extra],
      }
    })
  }
}

function makeInjectedMessage(text, source) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }
}

function escapeAttr(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

function escapeXmlText(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function renderSkillContent(skill) {
  const base = skill.resourceBase
  const resourceLines = []
  if (!base) {
    resourceLines.push('Resources for this skill are managed by provider "' + escapeXmlText(skill.provider || 'unknown') + '".')
  } else if (base.kind === 'directory') {
    resourceLines.push('Base directory for this skill: ' + escapeXmlText(base.path))
    resourceLines.push('Note: this floating draft window has no local file or shell tools; follow the instructions below directly.')
  } else if (base.kind === 'url') {
    resourceLines.push('Base URL for this skill: ' + escapeXmlText(base.url))
  } else if (base.kind === 'opaque') {
    resourceLines.push('Resources for this skill: ' + escapeXmlText(base.description || ''))
  }
  return [
    '<skill_content name="' + escapeAttr(skill.name) + '">',
    '<skill_resources>',
    ...resourceLines,
    '</skill_resources>',
    '',
    '<skill_instructions>',
    String(skill.content || ''),
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
}

function getSkillsService() {
  try {
    if (runtime.ctx && typeof runtime.ctx.get === 'function') return runtime.ctx.get('skills') || null
  } catch {}
  return null
}

function resolveMainCwd(mainSessionId) {
  if (typeof mainSessionId !== 'string' || !mainSessionId) return null
  try {
    const liveAgent = runtime.ctx.agents && typeof runtime.ctx.agents.get === 'function'
      ? runtime.ctx.agents.get(mainSessionId)
      : null
    const liveCwd = liveAgent && liveAgent.session && liveAgent.session.header && liveAgent.session.header.cwd
    if (typeof liveCwd === 'string' && liveCwd) return liveCwd
  } catch {}
  try {
    const registry = runtime.ctx.workspaceRegistry
    if (registry && typeof registry.list === 'function') {
      for (const ws of registry.list()) {
        const ids = ws && ws.sessionIds
        if (Array.isArray(ids) && ids.includes(mainSessionId) && typeof ws.path === 'string' && ws.path) {
          return ws.path
        }
      }
    }
  } catch {}
  return null
}

function isAbsLike(raw) {
  return raw.startsWith('/') || raw === '~' || raw.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(raw)
}

function expandHome(raw) {
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return raw
}

function toPosixDisplay(p) {
  return String(p).replaceAll('\\', '/')
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function subsequenceScore(target, query) {
  let ti = 0
  let gap = 0
  for (const ch of query) {
    const idx = target.indexOf(ch, ti)
    if (idx < 0) return null
    gap += idx - ti
    ti = idx + 1
  }
  return Math.max(0, 100 - gap)
}

function scoreCandidate(candidate, query) {
  if (!query) return 0
  const p = candidate.path.toLowerCase()
  const base = p.slice(p.lastIndexOf('/') + 1)
  const needle = query.toLowerCase()
  const dirBonus = candidate.kind === 'directory' ? 25 : 0
  if (base === needle) return 1000 + dirBonus
  if (base.startsWith(needle)) return 900 + dirBonus
  if (base.includes(needle)) return 700 + dirBonus
  if (p.includes(needle)) return 500 + dirBonus
  const sub = subsequenceScore(p, needle)
  return sub === null ? null : 300 + sub + dirBonus
}

function rankFileCandidates(candidates, query, limit) {
  const ranked = []
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, query)
    if (score !== null) ranked.push({ candidate, score })
  }
  ranked.sort((a, b) => (
    b.score - a.score
    || (a.candidate.kind === 'directory' ? 0 : 1) - (b.candidate.kind === 'directory' ? 0 : 1)
    || (!query ? 0 : a.candidate.path.length - b.candidate.path.length)
    || compareText(a.candidate.path, b.candidate.path)
  ))
  return ranked.slice(0, limit).map((row) => row.candidate)
}

async function resolveSafeRelDir(root, displayDir) {
  const resolvedRoot = resolve(root)
  const target = resolve(resolvedRoot, displayDir || '.')
  const fromRoot = relative(resolvedRoot, target)
  if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) return null
  let current = resolvedRoot
  for (const segment of fromRoot.split(sep).filter(Boolean)) {
    current = join(current, segment)
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink() || !info.isDirectory()) return null
    } catch {
      return null
    }
  }
  return target
}

async function readDirSorted(absDir) {
  try {
    const entries = await readdir(absDir, { withFileTypes: true })
    return entries.sort((a, b) => compareText(a.name, b.name))
  } catch {
    return []
  }
}

async function getWorkspaceFileIndex(root) {
  const key = resolve(root)
  const now = Date.now()
  const cached = runtime.fileIndexes.get(key)
  if (cached && now - cached.at < FILE_INDEX_TTL_MS) return cached.entries
  const entries = []
  const queue = [{ abs: key, rel: '' }]
  for (let i = 0; i < queue.length && entries.length < MAX_FILE_INDEX_ENTRIES; i++) {
    const cur = queue[i]
    const list = await readDirSorted(cur.abs)
    for (const entry of list) {
      const relPath = cur.rel ? cur.rel + '/' + entry.name : entry.name
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue
        entries.push({ path: relPath, kind: 'directory' })
        queue.push({ abs: join(cur.abs, entry.name), rel: relPath })
      } else if (entry.isFile()) {
        entries.push({ path: relPath, kind: 'file' })
      }
      if (entries.length >= MAX_FILE_INDEX_ENTRIES) break
    }
  }
  runtime.fileIndexes.set(key, { at: now, entries })
  return entries
}

async function listFilesForQuery(body) {
  const rawQuery = typeof body.query === 'string' ? body.query : ''
  const query = toPosixDisplay(rawQuery)
  const cwd = resolveMainCwd(body.mainSessionId)
  if (isAbsLike(rawQuery)) {
    const expanded = toPosixDisplay(expandHome(rawQuery))
    const slash = expanded.lastIndexOf('/')
    const dirPart = slash >= 0 ? expanded.slice(0, slash + 1) : ''
    const fragment = slash >= 0 ? expanded.slice(slash + 1) : expanded
    const rawSlash = query.lastIndexOf('/')
    const displayPrefix = rawSlash >= 0 ? query.slice(0, rawSlash + 1) : ''
    const entries = await readDirSorted(dirPart || sep)
    const candidates = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') && !fragment.startsWith('.')) continue
      if (entry.isDirectory()) {
        candidates.push({ path: displayPrefix + entry.name, kind: 'directory', absolute: true })
      } else if (entry.isFile()) {
        candidates.push({ path: displayPrefix + entry.name, kind: 'file', absolute: true })
      }
    }
    return {
      cwd,
      workspaceName: cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : null,
      items: rankFileCandidates(candidates, fragment, MAX_FILE_RESULTS),
      hint: null,
    }
  }
  if (!cwd) {
    return {
      cwd: null,
      workspaceName: null,
      items: [],
      hint: '当前主会话未关联工作区，可输入绝对路径（如 @/path/to/file）',
    }
  }
  const workspaceName = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd
  const slash = query.lastIndexOf('/')
  if (!query || slash >= 0) {
    const displayDir = slash < 0 ? '' : query.slice(0, slash + 1)
    const fragment = slash < 0 ? '' : query.slice(slash + 1)
    if (displayDir.split('/').some((seg) => EXCLUDED_DIRS.has(seg))) {
      return { cwd, workspaceName, items: [], hint: null }
    }
    const absDir = await resolveSafeRelDir(cwd, displayDir)
    if (!absDir) return { cwd, workspaceName, items: [], hint: null }
    const entries = await readDirSorted(absDir)
    const candidates = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') && !fragment.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue
        candidates.push({ path: displayDir + entry.name, kind: 'directory', absolute: false })
      } else if (entry.isFile()) {
        candidates.push({ path: displayDir + entry.name, kind: 'file', absolute: false })
      }
    }
    return { cwd, workspaceName, items: rankFileCandidates(candidates, fragment, MAX_FILE_RESULTS), hint: null }
  }
  const index = await getWorkspaceFileIndex(cwd)
  const filtered = index.filter((entry) => {
    if (query.startsWith('.') || query.includes('/.')) return true
    return !entry.path.split('/').some((seg) => seg.startsWith('.'))
  })
  return { cwd, workspaceName, items: rankFileCandidates(filtered, query, MAX_FILE_RESULTS), hint: null }
}

async function listSkillsForQuery(record, rt, body) {
  const skillsSvc = getSkillsService()
  if (!skillsSvc || typeof skillsSvc.list !== 'function') {
    return { items: [], available: false, hint: '当前环境未启用技能服务' }
  }
  const cwd = resolveMainCwd(body.mainSessionId)
  const query = (typeof body.query === 'string' ? body.query : '').trim().toLowerCase()
  let summaries = []
  try {
    summaries = await skillsSvc.list({
      cwd: cwd || undefined,
      scope: rt && rt.agent ? rt.agent : undefined,
    })
  } catch (error) {
    return { items: [], available: true, hint: '读取技能列表失败：' + messageOf(error) }
  }
  const activeSet = new Set(normalizeSkillList(record && record.activatedSkills))
  const rows = []
  for (const s of summaries) {
    if (!s || typeof s.name !== 'string') continue
    if (!s.invocation || s.invocation.userInvocable !== true) continue
    const name = s.name
    const description = typeof s.description === 'string' ? s.description.replace(/\s+/g, ' ').trim() : ''
    if (query) {
      const hay = (name + ' ' + description).toLowerCase()
      if (!hay.includes(query)) continue
    }
    let score = 0
    if (query) {
      const nl = name.toLowerCase()
      if (nl === query) score = 3
      else if (nl.startsWith(query)) score = 2
      else if (nl.includes(query)) score = 1
    }
    rows.push({ name, description: truncate(description, 160), active: activeSet.has(name), score })
  }
  rows.sort((a, b) => b.score - a.score || compareText(a.name, b.name))
  return {
    items: rows.slice(0, MAX_SKILL_RESULTS).map(({ name, description, active }) => ({ name, description, active })),
    available: true,
    hint: null,
  }
}

function extractAtPaths(text) {
  const out = []
  const seen = new Set()
  AT_MENTION_RE.lastIndex = 0
  let m
  while ((m = AT_MENTION_RE.exec(text)) !== null) {
    const raw = (m[1] !== undefined ? m[1] : m[2]) || ''
    const cleaned = m[1] !== undefined ? raw.trim() : raw.replace(/[:：]+$/, '').trim()
    if (!cleaned || cleaned === '@' || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

function extractSkillGestures(text) {
  const out = []
  const seen = new Set()
  SKILL_GESTURE_RE.lastIndex = 0
  let m
  while ((m = SKILL_GESTURE_RE.exec(text)) !== null) {
    const name = m[1]
    if (!name || !SKILL_NAME_RE.test(name) || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

async function buildReferencedFilesContext(paths, cwd) {
  if (!paths.length) return { xml: null, attached: [], warnings: [] }
  const blocks = []
  const attached = []
  const warnings = []
  let remaining = MAX_TOTAL_FILE_CHARS
  const limited = paths.slice(0, MAX_REF_FILES)
  if (paths.length > MAX_REF_FILES) {
    warnings.push('超过单条上限，仅附带前 ' + MAX_REF_FILES + ' 个 @引用')
  }
  for (const ref of limited) {
    let absPath
    if (isAbsLike(ref)) {
      absPath = resolve(expandHome(ref))
    } else {
      if (!cwd) {
        warnings.push('无法解析相对路径 @' + ref + '（当前主会话无工作区）')
        blocks.push('<file path="' + escapeAttr(ref) + '" status="missing">当前主会话未关联工作区，无法解析相对路径。</file>')
        continue
      }
      const root = resolve(cwd)
      absPath = resolve(root, ref)
      const rel = relative(root, absPath)
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        warnings.push('已跳过越界相对路径 @' + ref)
        blocks.push('<file path="' + escapeAttr(ref) + '" status="blocked">相对路径超出当前工作区，如需读取请使用绝对路径。</file>')
        continue
      }
    }
    let info
    try {
      info = await stat(absPath)
    } catch (error) {
      warnings.push('找不到文件 @' + ref)
      blocks.push('<file path="' + escapeAttr(ref) + '" status="error">读取失败：' + escapeXmlText(messageOf(error)) + '</file>')
      continue
    }
    if (info.isDirectory()) {
      const entries = await readDirSorted(absPath)
      const names = entries.slice(0, MAX_DIR_ENTRIES).map((entry) => entry.name + (entry.isDirectory() ? '/' : ''))
      const more = entries.length > MAX_DIR_ENTRIES ? '\n...（共 ' + entries.length + ' 项，仅列出前 ' + MAX_DIR_ENTRIES + ' 项）' : ''
      blocks.push('<directory path="' + escapeAttr(ref) + '" resolved="' + escapeAttr(absPath) + '">\n' + escapeXmlText(names.join('\n') + more) + '\n</directory>')
      attached.push(ref.replace(/[\\/]+$/, '') + '/')
      continue
    }
    if (!info.isFile()) {
      warnings.push('已跳过非常规文件 @' + ref)
      blocks.push('<file path="' + escapeAttr(ref) + '" status="skipped">不是普通文件或目录。</file>')
      continue
    }
    const ext = extname(absPath).toLowerCase()
    if (BINARY_EXTS.has(ext)) {
      warnings.push('已跳过二进制文件 @' + ref)
      blocks.push('<file path="' + escapeAttr(ref) + '" status="binary">二进制文件（' + info.size + ' 字节），宿主只读内联暂不支持解析。</file>')
      continue
    }
    if (remaining <= 0) {
      warnings.push('已达到总字符上限，跳过 @' + ref)
      blocks.push('<file path="' + escapeAttr(ref) + '" status="skipped">已达到单条消息内联字符上限。</file>')
      continue
    }
    try {
      const raw = await readFile(absPath)
      const buf = raw.length > MAX_FILE_READ_BYTES ? raw.subarray(0, MAX_FILE_READ_BYTES) : raw
      const byteTruncated = raw.length > MAX_FILE_READ_BYTES
      const sample = buf.subarray(0, Math.min(4096, buf.length))
      if (sample.includes(0)) {
        warnings.push('已跳过二进制文件 @' + ref)
        blocks.push('<file path="' + escapeAttr(ref) + '" status="binary">检测到二进制内容，宿主只读内联暂不支持解析。</file>')
        continue
      }
      const fullText = buf.toString('utf8')
      const budget = Math.min(MAX_FILE_CHARS, remaining)
      const truncated = byteTruncated || fullText.length > budget
      const content = fullText.length > budget ? fullText.slice(0, budget) : fullText
      remaining -= content.length
      const note = truncated ? '\n[已截断：原文件共 ' + info.size + ' 字节，仅附带前 ' + content.length + ' 字符]' : ''
      if (truncated) warnings.push('@' + ref + ' 内容过长，已截断')
      blocks.push('<file path="' + escapeAttr(ref) + '" resolved="' + escapeAttr(absPath) + '" truncated="' + String(truncated) + '">\n' + escapeXmlText(content) + note + '\n</file>')
      attached.push(ref)
    } catch (error) {
      warnings.push('读取失败 @' + ref)
      blocks.push('<file path="' + escapeAttr(ref) + '" status="error">读取失败：' + escapeXmlText(messageOf(error)) + '</file>')
    }
  }
  if (!blocks.length) return { xml: null, attached, warnings }
  const xml = [
    '<referenced_files>',
    '以下内容由系统根据用户消息中的 @路径 只读附带，仅供本次分析参考。请勿声称查看了未附带、被跳过或被截断的内容。',
    '',
    blocks.join('\n\n'),
    '</referenced_files>',
  ].join('\n')
  return { xml, attached, warnings }
}

function sessionHasSkillContent(agent, skillName, decisionMessages) {
  const marker = '<skill_content name="' + escapeAttr(skillName) + '">'
  if (Array.isArray(decisionMessages)) {
    for (const msg of decisionMessages) {
      if (!msg) continue
      if (msg.source && (msg.source.kind === 'skill-invocation' || msg.source.kind === 'draft-window-skill') && msg.source.name === skillName) return true
      const t = textOf(msg.content)
      if (t && t.includes(marker)) return true
    }
  }
  try {
    const events = agent && agent.session && typeof agent.session.snapshotEvents === 'function'
      ? agent.session.snapshotEvents()
      : []
    for (const event of events) {
      if (!event || event.type !== 'user/message' || !event.data) continue
      const src = event.data.source
      if (src && (src.kind === 'skill-invocation' || src.kind === 'draft-window-skill') && src.name === skillName) return true
      const t = textOf(event.data.content)
      if (t && t.includes(marker)) return true
    }
  } catch {}
  return false
}

async function collectPreStepInjections(rt, agent, decisionMessages, signal) {
  const extra = []
  if (rt.pendingInjections.length > 0) {
    extra.push(...rt.pendingInjections.splice(0))
  }
  const skillsSvc = getSkillsService()
  const activeSkills = normalizeSkillList(rt.rec && rt.rec.activatedSkills)
  if (skillsSvc && activeSkills.length > 0) {
    for (const skillName of activeSkills) {
      if (signal && signal.aborted) break
      if (sessionHasSkillContent(agent, skillName, decisionMessages)) continue
      try {
        const skill = await skillsSvc.get(skillName, {
          cwd: rt.lastMainCwd || undefined,
          signal,
          scope: agent,
        })
        if (skill && skill.invocation && skill.invocation.userInvocable === true) {
          extra.push(makeInjectedMessage(renderSkillContent(skill), {
            kind: 'draft-window-skill',
            name: skillName,
            form: 'instructions',
          }))
        }
      } catch {}
    }
  }
  if (rt.pendingDeactivated && rt.pendingDeactivated.size > 0) {
    const list = [...rt.pendingDeactivated]
    rt.pendingDeactivated.clear()
    extra.push(makeInjectedMessage(
      '<system-reminder>用户已停用技能：' + list.map((s) => '/' + s).join('、') + '。从本轮起停止使用这些技能，除非用户再次通过 /技能名 启用。</system-reminder>',
      { kind: 'draft-window-skill-policy', form: 'deactivate' }
    ))
  }
  if (rt.pendingSkillPolicy) {
    rt.pendingSkillPolicy = false
    if (activeSkills.length > 0) {
      extra.push(makeInjectedMessage(
        '<system-reminder>当前标签页已启用技能：' + activeSkills.map((s) => '/' + s).join('、') + '。仅在当前问题确实适用时按对应技能处理；若当前问题与技能无关，请直接正常回答，不要强行套用。未启用的技能请勿使用。</system-reminder>',
        { kind: 'draft-window-skill-policy', form: 'active' }
      ))
    }
  }
  return extra
}

// Record model/selection into the agent event log. Must happen before step preparation;
// overriding the route via agent/request is rejected by the loop.
function syncAgentSelection(rt, selection) {
  if (!selection) return
  try {
    if (rt.agent && rt.agent.model && typeof rt.agent.model.select === 'function') {
      rt.agent.model.select(selection)
    }
  } catch (error) {
    try { runtime.ctx.logger.warn('[draft-window] model.select failed: ' + messageOf(error)) } catch {}
  }
}

function bindAttached(rt, handle) {
  rt.handle = handle
  rt.agent = handle.agent
  rt.session = handle.agent.session
  rt.attached = true
  rt.status = 'idle'
  rt.activity = null
  runtime.bySession.set(rt.session.id, rt)
  syncAgentSelection(rt, normalizeSelection(rt.rec.selection) || rt.selectionState.current)
  populateFromHistory(rt)
}

async function attachByResume(rt) {
  const record = rt.rec
  const selection = normalizeSelection(record.selection) || defaultSelection()
  record.selection = selection
  rt.selectionState.current = selection
  const setup = makeSetup()
  try {
    const handle = await runtime.ctx.agents.resume({
      resumeSessionId: record.sessionId,
      agentOptions: toAgentOptions(selection),
      setup,
    })
    bindAttached(rt, handle)
    return
  } catch (firstError) {
    try {
      const handle = await runtime.ctx.agents.create({
        sessionId: record.sessionId,
        meta: { origin: 'subagent', agentPreset: PRESET_ID },
        agentOptions: toAgentOptions(selection),
        setup,
      })
      bindAttached(rt, handle)
      return
    } catch {
      throw firstError
    }
  }
}

async function attachDraft(rt) {
  if (rt.attached && rt.agent) return
  if (rt.loading) { await rt.loading; return }
  const job = (async () => {
    rt.error = null
    try {
      await attachByResume(rt)
    } catch (error) {
      rt.error = messageOf(error)
      try { runtime.ctx.logger.warn('[draft-window] 恢复会话失败：' + (error && error.stack ? error.stack : String(error))) } catch {}
      rt.version += 1
    }
  })()
  rt.loading = job
  try { await job } finally { if (rt.loading === job) rt.loading = null }
}

async function detachRuntime(rt, options) {
  const handle = rt.handle
  if (rt.session) runtime.bySession.delete(rt.session.id)
  rt.handle = null
  rt.agent = null
  rt.session = null
  rt.attached = false
  rt.loading = null
  rt.stream = null
  rt.activity = null
  rt.status = 'idle'
  if (handle) {
    try { await handle.dispose() } catch (error) {
      try { runtime.ctx.logger.warn('[draft-window] 释放会话失败：' + messageOf(error)) } catch {}
    }
  }
  if (options && options.archive) {
    try {
      await runtime.ctx.workspaceRegistry.archiveSession(rt.rec.sessionId, { stopActivity: true })
    } catch (error) {
      try { runtime.ctx.logger.warn('[draft-window] 归档会话失败：' + messageOf(error)) } catch {}
    }
  }
}

async function detachAll(options) {
  const runs = [...runtime.runs.values()]
  for (const rt of runs) {
    if (rt.attached || rt.handle) {
      await detachRuntime(rt, options)
      bump(rt)
    }
  }
}

// ---------------------------------------------------------------------------
// transcript folding (live events + history replay)
// ---------------------------------------------------------------------------

function applyEvent(rt, event, replay) {
  if (!event || typeof event !== 'object') return
  const type = event.type
  if (type === 'user/message') {
    if (!replay) return
    const source = event.data && event.data.source
    if (!source || source.kind !== 'user') return
    const text = textOf(event.data.content)
    const imageRefs = imagesFromContent(event.data.content)
    if (!text && imageRefs.length === 0) return
    const item = { kind: 'user', id: event.data.id || ('user:' + String(event.seq || rt.version)), text: truncate(text, MAX_TEXT) }
    if (imageRefs.length > 0) item.images = imageRefs
    pushItem(rt, item)
    return
  }
  if (type === 'assistant/message') {
    const message = event.data && event.data.message
    if (!message) return
    const text = textOf(message.content)
    let placeholder = -1
    for (let i = rt.items.length - 1; i >= 0; i--) {
      const item = rt.items[i]
      if (item.kind === 'assistant' && typeof item.id === 'string' && item.id.indexOf('stream:') === 0) { placeholder = i; break }
    }
    rt.stream = null
    if (text && text.trim()) {
      const item = { kind: 'assistant', id: message.id || ('assistant:' + String(event.seq || rt.version)), text: truncate(text, MAX_TEXT) }
      if (placeholder >= 0) rt.items[placeholder] = item
      else pushItem(rt, item)
    } else if (placeholder >= 0) {
      rt.items.splice(placeholder, 1)
    }
    if (Array.isArray(message.content)) {
      let toolName = ''
      for (const block of message.content) {
        if (block && block.type === 'tool-call' && block.id) {
          toolName = block.name || '工具'
          pushItem(rt, { kind: 'tool', id: 'tool:' + block.id, name: block.name || '工具', text: '', pending: true })
        }
      }
      if (!replay) {
        if (toolName) setActivity(rt, 'tool', toolName)
        else setActivity(rt, 'thinking')
      }
    } else if (!replay) {
      setActivity(rt, 'thinking')
    }
    return
  }
  if (type === 'tool/result') {
    const message = event.data && event.data.message
    if (!message) return
    const id = 'tool:' + message.toolCallId
    const text = textOf(message.content)
    const index = rt.items.findIndex((item) => item.id === id)
    const existing = index >= 0 ? rt.items[index] : null
    const item = {
      kind: 'tool',
      id,
      name: existing && existing.name ? existing.name : '工具',
      text: truncate(text, MAX_TOOL_TEXT),
      pending: false,
      isError: message.isError === true,
    }
    if (index >= 0) rt.items[index] = item
    else pushItem(rt, item)
    if (!replay) {
      const pending = pendingToolName(rt)
      if (pending) setActivity(rt, 'tool', pending)
      else setActivity(rt, 'thinking')
    }
    return
  }
  if (type === 'turn/end') {
    const reason = event.data && event.data.reason
    const seq = String(event.seq !== undefined ? event.seq : rt.version)
    let notice = null
    let level = 'warn'
    if (reason && reason.kind === 'aborted') {
      const cause = reason.reason
      const kind = cause && cause.kind
      if (kind === 'disposed') notice = null
      else if (kind === 'user') notice = '已停止生成。'
      else notice = '已中止' + (cause && cause.reason ? '：' + String(cause.reason) : '。')
    } else if (reason && reason.kind === 'error') {
      notice = '请求失败：' + errorText(reason.error)
      level = 'error'
    } else if (reason && reason.kind === 'max-tokens') {
      notice = '回答达到长度上限，已截断。'
    } else if (reason && reason.kind === 'blocked') {
      notice = '这次请求被拦截了。'
    }
    if (notice) pushItem(rt, { kind: 'notice', id: 'notice:' + seq, text: truncate(notice, 1000), level })
    rt.stream = null
    clearActivity(rt)
    return
  }
}

function populateFromHistory(rt) {
  let events = []
  try {
    events = rt.session && typeof rt.session.snapshotEvents === 'function' ? rt.session.snapshotEvents() : []
  } catch (error) {
    events = []
  }
  rt.items = []
  rt.stream = null
  rt.activity = null
  const previous = rt.replaying
  rt.replaying = true
  try {
    for (const event of events) applyEvent(rt, event, true)
  } finally {
    rt.replaying = previous
  }
  trimItems(rt)
  if (rt.rec && rt.items.some((item) => item.kind === 'user') && rt.rec.hasMessages !== true) {
    rt.rec.hasMessages = true
    saveSoon()
  }
  rt.version += 1
}

function onSessionEvent(session, event) {
  if (!session || typeof session.id !== 'string') return
  const rt = runtime.bySession.get(session.id)
  if (!rt || !rt.attached || !rt.session || rt.session.id !== session.id) return
  applyEvent(rt, event, false)
  if (rt.rec && typeof rt.rec === 'object') {
    rt.rec.updatedAt = Date.now()
    saveSoon()
  }
  bump(rt)
}

function onAssistantStream(payload) {
  const agent = payload && payload.agent
  const frame = payload && payload.frame
  if (!agent || !frame) return
  const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : agent.id
  const rt = runtime.bySession.get(sessionId)
  if (!rt || !rt.attached) return
  if (frame.type === 'start') {
    rt.stream = { attemptId: frame.attemptId, text: '' }
    setActivity(rt, 'thinking')
    bump(rt)
    return
  }
  if (frame.type === 'chunk') {
    if (!rt.stream) rt.stream = { attemptId: frame.attemptId, text: '' }
    const chunk = frame.chunk
    if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      rt.stream.text = truncate(rt.stream.text + chunk.text, MAX_TEXT)
      setActivity(rt, 'writing')
      bump(rt)
      return
    }
    if (chunk && chunk.type === 'reasoning-delta') {
      if (setActivity(rt, 'thinking')) bump(rt)
      return
    }
    if (chunk && chunk.type === 'tool-call-delta') {
      const prevName = rt.activity && rt.activity.kind === 'tool' ? rt.activity.name : ''
      const name = chunk.name && typeof chunk.name === 'string' ? chunk.name : prevName
      if (setActivity(rt, 'tool', name || '')) bump(rt)
      return
    }
    if (chunk && chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      if (setActivity(rt, 'tool', '')) bump(rt)
      return
    }
    return
  }
  if (frame.type === 'end') {
    if (rt.stream && rt.stream.attemptId === frame.attemptId) {
      rt.stream = null
      bump(rt)
    }
  }
}

function onAgentStatus(payload) {
  const agent = payload && payload.agent
  const status = payload && payload.status
  if (!agent || typeof status !== 'string') return
  const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : agent.id
  const rt = runtime.bySession.get(sessionId)
  if (!rt || !rt.attached) return
  rt.status = status
  if (status === 'idle') {
    rt.stream = null
    clearActivity(rt)
  } else if (!rt.activity) {
    setActivity(rt, 'thinking')
  }
  bump(rt)
}

// ---------------------------------------------------------------------------
// payloads
// ---------------------------------------------------------------------------

function draftHasMessages(record) {
  if (!record) return false
  if (record.hasMessages === true) return true
  const rt = runtimeOf(record)
  if (rt && rt.items.some((item) => item.kind === 'user')) return true
  return false
}

function nextDraftTitle() {
  const used = new Set()
  for (const draft of runtime.state.drafts) {
    const m = /^草稿 (\d+)$/.exec(draft && draft.title ? draft.title : '')
    if (m) used.add(Number(m[1]))
  }
  let n = 1
  while (used.has(n)) n += 1
  return '草稿 ' + n
}

function tabPayload(record, rt, full) {
  const payload = {
    id: record.id,
    title: record.title,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    selection: currentSelection(record) || defaultSelection(),
    activatedSkills: normalizeSkillList(record.activatedSkills),
    hasMessages: draftHasMessages(record),
    status: rt ? rt.status : 'idle',
    error: rt ? rt.error : null,
    attached: rt ? rt.attached === true : false,
    version: rt ? rt.version : 0,
    busy: rt ? rt.busy === true : false,
    activity: rt && rt.activity
      ? { kind: rt.activity.kind, name: rt.activity.name || '', since: rt.activity.since }
      : null,
    items: [],
    streamText: '',
  }
  if (full) {
    payload.items = rt ? rt.items : []
    payload.streamText = rt && rt.stream ? rt.stream.text : ''
  }
  return payload
}

function historyPayload(record) {
  return {
    id: record.id,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function pageState() {
  const activeId = runtime.state.activeId
  const tabs = []
  for (const id of runtime.state.tabs) {
    const record = runtime.draftsById.get(id)
    if (!record) continue
    tabs.push(tabPayload(record, runtimeOf(record), id === activeId))
  }
  const drafts = runtime.state.drafts
    .filter((draft) => draftHasMessages(draft))
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map(historyPayload)
  return {
    window: { ...runtime.state.window },
    tabs,
    activeId: runtime.state.tabs.includes(activeId) ? activeId : null,
    drafts,
    defaultSelection: defaultSelection(),
    fontSize: runtime.state.ui && Number.isFinite(runtime.state.ui.fontSize) ? runtime.state.ui.fontSize : FONT_DEFAULT,
  }
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

function placeWindowIfNeeded(body) {
  const win = runtime.state.window
  const vw = Number.isFinite(body.vw) && body.vw > 0 ? body.vw : null
  const vh = Number.isFinite(body.vh) && body.vh > 0 ? body.vh : null
  let w = Number.isFinite(win.w) ? Math.round(win.w) : 500
  let h = Number.isFinite(win.h) ? Math.round(win.h) : 640
  w = clamp(w, MIN_W, vw ? Math.max(MIN_W, vw - 24) : 1200)
  h = clamp(h, MIN_H, vh ? Math.max(MIN_H, vh - 24) : 1200)
  win.w = w
  win.h = h
  if (Number.isFinite(win.x) && Number.isFinite(win.y)) {
    win.x = clamp(Math.round(win.x), 0, vw ? Math.max(0, vw - w) : 6000)
    win.y = clamp(Math.round(win.y), 0, vh ? Math.max(0, vh - h) : 6000)
    return
  }
  win.x = vw ? Math.round(Math.max(0, Math.min(vw - w, (vw - w) / 2))) : 140
  win.y = vh ? Math.round(Math.max(0, Math.min(vh - h, (vh - h) / 2))) : 90
}

async function createDraft(body) {
  placeWindowIfNeeded(body)
  runtime.state.window.collapsed = false
  const now = Date.now()
  const record = {
    id: randomUUID(),
    sessionId: 'session-' + randomUUID(),
    title: nextDraftTitle(),
    createdAt: now,
    updatedAt: now,
    selection: defaultSelection(),
    activatedSkills: [],
    hasMessages: false,
  }
  runtime.state.drafts.push(record)
  runtime.draftsById.set(record.id, record)
  runtime.state.tabs.push(record.id)
  runtime.state.activeId = record.id
  const rt = ensureRuntime(record)
  rt.selectionState.current = record.selection
  await enqueuePersist()
  try {
    const selection = normalizeSelection(record.selection) || defaultSelection()
    const handle = await runtime.ctx.agents.create({
      sessionId: record.sessionId,
      meta: { origin: 'subagent', agentPreset: PRESET_ID },
      agentOptions: toAgentOptions(selection),
      setup: makeSetup(),
    })
    bindAttached(rt, handle)
  } catch (error) {
    runtime.state.drafts = runtime.state.drafts.filter((item) => item !== record)
    runtime.draftsById.delete(record.id)
    const idx = runtime.state.tabs.indexOf(record.id)
    if (idx >= 0) runtime.state.tabs.splice(idx, 1)
    if (runtime.state.activeId === record.id) {
      runtime.state.activeId = runtime.state.tabs[Math.max(0, idx - 1)] || null
    }
    runtime.runs.delete(record.id)
    void enqueuePersist()
    throw httpError(500, 'CREATE_FAILED', '创建会话失败：' + messageOf(error))
  }
}

function pickActiveAfterRemoval(id, removedAtIndex) {
  if (runtime.state.activeId !== id) return
  const tabs = runtime.state.tabs
  runtime.state.activeId = tabs[removedAtIndex] || tabs[removedAtIndex - 1] || null
}

async function activateDraft(record, rt) {
  if (runtime.state.activeId !== record.id) {
    runtime.state.activeId = record.id
    saveSoon()
  }
  if (!runtime.state.window.collapsed) await attachDraft(rt)
  bump(rt)
  return pageState()
}

async function closeTab(record, rt) {
  const index = runtime.state.tabs.indexOf(record.id)
  if (index < 0) return pageState()
  runtime.state.tabs.splice(index, 1)
  pickActiveAfterRemoval(record.id, index)
  const live = runtimeOf(record) || rt
  if (!draftHasMessages(record)) {
    if (live) {
      await detachRuntime(live, { archive: true })
      runtime.runs.delete(record.id)
    } else {
      try { await runtime.ctx.workspaceRegistry.archiveSession(record.sessionId, { stopActivity: true }) } catch {}
    }
    runtime.state.drafts = runtime.state.drafts.filter((item) => item !== record)
    runtime.draftsById.delete(record.id)
    await enqueuePersist()
    return pageState()
  }
  saveSoon()
  if (live) {
    await detachRuntime(live, { archive: false })
    bump(live)
  }
  return pageState()
}

async function openDraft(record, rt) {
  if (!runtime.state.tabs.includes(record.id)) runtime.state.tabs.push(record.id)
  runtime.state.activeId = record.id
  runtime.state.window.collapsed = false
  saveSoon()
  await attachDraft(rt)
  bump(rt)
  return pageState()
}

async function discardDraft(record, rt) {
  const index = runtime.state.tabs.indexOf(record.id)
  if (index >= 0) {
    runtime.state.tabs.splice(index, 1)
    pickActiveAfterRemoval(record.id, index)
  } else if (runtime.state.activeId === record.id) {
    runtime.state.activeId = runtime.state.tabs[0] || null
  }
  const live = runtimeOf(record)
  if (live) {
    await detachRuntime(live, { archive: true })
    runtime.runs.delete(record.id)
  } else {
    try { await runtime.ctx.workspaceRegistry.archiveSession(record.sessionId, { stopActivity: true }) } catch {}
  }
  runtime.state.drafts = runtime.state.drafts.filter((item) => item !== record)
  runtime.draftsById.delete(record.id)
  await enqueuePersist()
  return pageState()
}

async function expandWindow() {
  runtime.state.window.collapsed = false
  if (!runtime.state.activeId || !runtime.state.tabs.includes(runtime.state.activeId)) {
    runtime.state.activeId = runtime.state.tabs[0] || null
  }
  saveSoon()
  if (runtime.state.activeId) {
    const record = runtime.draftsById.get(runtime.state.activeId)
    if (record) {
      const rt = ensureRuntime(record)
      await attachDraft(rt)
      bump(rt)
    }
  }
  return pageState()
}

async function collapseWindow() {
  runtime.state.window.collapsed = true
  await enqueuePersist()
  await detachAll({ archive: false })
  return pageState()
}

async function sendMessage(record, rt, body) {
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  const imageParts = normalizeImageParts(body.images)
  if (!text && imageParts.length === 0) throw httpError(400, 'EMPTY', '先说点什么或添加图片再发送')
  if (rt.busy) throw httpError(409, 'BUSY', '上一条还在发送中')
  rt.busy = true
  try {
    if (!rt.attached || !rt.agent) await attachDraft(rt)
    if (!rt.attached || !rt.agent) throw httpError(503, 'NOT_READY', rt.error || '会话还没准备好')
    const mainCwd = resolveMainCwd(body.mainSessionId)
    if (mainCwd) rt.lastMainCwd = mainCwd

    // 0. Images: check model support, then admit them into durable attachment refs
    let admittedContent = null
    if (imageParts.length > 0) {
      const selection = normalizeSelection(record.selection) || rt.selectionState.current || defaultSelection()
      await checkImageModelSupport(selection)
      const attachments = typeof runtime.ctx.get === 'function' ? runtime.ctx.get('attachments') : undefined
      if (!attachments || typeof attachments.admitPromptContent !== 'function') {
        throw httpError(500, 'ATTACHMENTS_UNAVAILABLE', '当前宿主不支持图片附件')
      }
      const parts = []
      if (text) parts.push({ type: 'text', text })
      for (const part of imageParts) parts.push(part)
      try {
        admittedContent = await attachments.admitPromptContent(parts)
      } catch (error) {
        throw httpError(400, 'IMAGE_REJECTED', '图片无法发送：' + messageOf(error))
      }
    }

    // 1. Validate /skill gestures and activate them for this tab only
    const skillCandidates = extractSkillGestures(text)
    const activated = normalizeSkillList(record.activatedSkills)
    record.activatedSkills = activated
    const newlyActivated = []
    if (skillCandidates.length > 0) {
      const skillsSvc = getSkillsService()
      if (skillsSvc && typeof skillsSvc.get === 'function') {
        for (const skillName of skillCandidates) {
          try {
            const skill = await skillsSvc.get(skillName, {
              cwd: mainCwd || undefined,
              scope: rt.agent,
            })
            if (skill && skill.invocation && skill.invocation.userInvocable === true) {
              if (!activated.includes(skillName)) {
                activated.push(skillName)
                newlyActivated.push(skillName)
                if (rt.pendingDeactivated) rt.pendingDeactivated.delete(skillName)
              }
            }
          } catch {}
        }
      }
    }
    if (newlyActivated.length > 0) {
      rt.pendingSkillPolicy = true
    }

    // 2. Resolve and inline @file references (read-only)
    const atPaths = extractAtPaths(text)
    const fileRefs = await buildReferencedFilesContext(atPaths, mainCwd)
    if (fileRefs.xml) {
      rt.pendingInjections.push(makeInjectedMessage(fileRefs.xml, {
        kind: 'draft-window-file-ref',
        files: fileRefs.attached,
      }))
    }

    const first = rt.items.every((item) => item.kind !== 'user')
    const label = deriveTitle(text) || (imageParts.length > 0 ? '图片' : '')
    if (first && label) record.title = label
    record.hasMessages = true
    record.updatedAt = Date.now()
    saveSoon()
    const userItem = { kind: 'user', id: 'local:' + randomUUID(), text: truncate(text, MAX_TEXT) }
    const imageRefs = admittedContent
      ? admittedContent.filter((part) => part && part.type === 'image' && part.attachment).map((part) => part.attachment)
      : []
    if (imageRefs.length > 0) userItem.images = imageRefs
    pushItem(rt, userItem)
    if (newlyActivated.length > 0) {
      pushItem(rt, {
        kind: 'notice',
        id: 'skill:' + randomUUID(),
        level: 'info',
        text: '已在本标签页启用技能：' + newlyActivated.map((s) => '/' + s).join('、') + '（后续按需使用）',
      })
    }
    if (fileRefs.attached.length > 0) {
      pushItem(rt, {
        kind: 'notice',
        id: 'files:' + randomUUID(),
        level: 'info',
        text: '已只读附带：' + fileRefs.attached.join('、'),
      })
    }
    if (fileRefs.warnings.length > 0) {
      pushItem(rt, {
        kind: 'notice',
        id: 'files-warn:' + randomUUID(),
        level: 'warn',
        text: fileRefs.warnings.join('；'),
      })
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: admittedContent || [{ type: 'text', text }],
      source: { kind: 'user', rpcId: randomUUID() },
    }
    rt.agent.followup(message)
    setActivity(rt, 'thinking')
    rt.error = null
    bump(rt)
    return pageState()
  } catch (error) {
    if (error && Number.isInteger(error.status)) throw error
    throw httpError(500, 'SEND_FAILED', '发送失败：' + messageOf(error))
  } finally {
    rt.busy = false
  }
}

async function deactivateSkill(record, rt, body) {
  const skillName = typeof body.name === 'string' ? body.name.trim() : ''
  if (!skillName) throw httpError(400, 'BAD_SKILL', '缺少技能名')
  const current = normalizeSkillList(record.activatedSkills)
  if (current.includes(skillName)) {
    record.activatedSkills = current.filter((item) => item !== skillName)
    if (!rt.pendingDeactivated) rt.pendingDeactivated = new Set()
    rt.pendingDeactivated.add(skillName)
    rt.pendingSkillPolicy = true
    pushItem(rt, {
      kind: 'notice',
      id: 'skill-off:' + randomUUID(),
      level: 'info',
      text: '已停用技能：/' + skillName,
    })
    record.updatedAt = Date.now()
    saveSoon()
    bump(rt)
  }
  return pageState()
}

async function stopDraft(record, rt) {
  if (rt.agent) {
    try { rt.agent.cancel({ kind: 'user' }, { keepInbox: true }) } catch {}
  }
  bump(rt)
  return pageState()
}

function patchWindow(body) {
  const win = runtime.state.window
  const vw = Number.isFinite(body.vw) && body.vw > 0 ? body.vw : null
  const vh = Number.isFinite(body.vh) && body.vh > 0 ? body.vh : null
  if (Number.isFinite(body.x)) win.x = Math.round(body.x)
  if (Number.isFinite(body.y)) win.y = Math.round(body.y)
  if (Number.isFinite(body.w)) win.w = Math.round(body.w)
  if (Number.isFinite(body.h)) win.h = Math.round(body.h)
  win.w = clamp(win.w, MIN_W, vw ? Math.max(MIN_W, vw - 16) : 1100)
  win.h = clamp(win.h, MIN_H, vh ? Math.max(MIN_H, vh - 16) : 1100)
  const visible = 56
  win.x = clamp(win.x, -(win.w - visible), vw ? vw - visible : 6000)
  win.y = clamp(win.y, 0, vh ? Math.max(0, vh - visible) : 6000)
  saveSoon()
}

async function setSelection(record, rt, body) {
  const next = normalizeSelection(body.selection)
  if (!next) throw httpError(400, 'BAD_SELECTION', '模型信息不完整')
  const previous = normalizeSelection(record.selection)
  record.selection = next
  rt.selectionState.current = next
  syncAgentSelection(rt, next)
  if (!previous || previous.provider !== next.provider || previous.model !== next.model || (previous.reasoningEffort || '') !== (next.reasoningEffort || '')) {
    pushItem(rt, {
      kind: 'notice',
      id: 'model:' + randomUUID(),
      level: 'info',
      text: '已切换模型：' + next.provider + '/' + next.model + (next.reasoningEffort ? ' · ' + next.reasoningEffort : ''),
    })
    bump(rt)
  }
  saveSoon()
  return pageState()
}

async function getModelCatalog() {
  const ctx = runtime.ctx
  const groups = []
  let providers = []
  try { providers = ctx.llm.listProviders() } catch { providers = [] }
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string' || !provider.id) continue
    let models = []
    try { models = await ctx.llm.listModels(provider.id) } catch { models = [] }
    const rows = []
    for (const model of models) {
      if (!model || typeof model.id !== 'string' || !model.id) continue
      const row = { id: model.id, name: model.name || model.id }
      if (model.description) row.description = model.description
      try {
        const info = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning = info && info.reasoning
        if (reasoning && Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0) {
          row.reasoning = {
            efforts: reasoning.efforts.map((effort) => ({
              id: effort.id,
              name: effort.name || effort.id,
              ...(effort.description ? { description: effort.description } : {}),
            })),
            ...(reasoning.defaultEffort ? { defaultEffort: reasoning.defaultEffort } : {}),
          }
        }
      } catch {}
      rows.push(row)
    }
    if (rows.length > 0) groups.push({ id: provider.id, name: provider.name || provider.id, models: rows })
  }
  return { groups }
}

async function readAttachmentImage(body) {
  const ref = body && body.ref
  if (!ref || typeof ref !== 'object' || typeof ref.attachmentId !== 'string' || typeof ref.mediaType !== 'string') {
    throw httpError(400, 'BAD_IMAGE_REF', '缺少图片引用')
  }
  const attachments = typeof runtime.ctx.get === 'function' ? runtime.ctx.get('attachments') : undefined
  if (!attachments || typeof attachments.readImage !== 'function') {
    throw httpError(503, 'ATTACHMENTS_UNAVAILABLE', '当前宿主不支持读取图片')
  }
  try {
    const stored = await attachments.readImage(ref)
    const data = stored && stored.data ? stored.data : null
    if (!data) throw new Error('empty image data')
    return { mediaType: ref.mediaType, dataUrl: 'data:' + ref.mediaType + ';base64,' + Buffer.from(data).toString('base64') }
  } catch (error) {
    throw httpError(404, 'IMAGE_NOT_FOUND', '读取图片失败：' + messageOf(error))
  }
}

async function handleAction(body) {
  const action = body.action
  if (action === 'page') return pageState()
  if (action === 'models') return getModelCatalog()
  if (action === 'files') return listFilesForQuery(body)
  if (action === 'image') return readAttachmentImage(body)
  if (action === 'create') {
    await createDraft(body)
    return pageState()
  }
  if (action === 'expand') return expandWindow()
  if (action === 'collapse') return collapseWindow()
  if (action === 'patch') {
    patchWindow(body)
    return pageState()
  }
  if (action === 'fontSize') {
    const size = Number(body.fontSize)
    if (!Number.isFinite(size)) throw httpError(400, 'BAD_FONT_SIZE', '字体大小无效')
    runtime.state.ui.fontSize = clamp(Math.round(size), FONT_MIN, FONT_MAX)
    saveSoon()
    return pageState()
  }
  const record = requireDraft(body.id)
  const rt = ensureRuntime(record)
  if (action === 'skills') return listSkillsForQuery(record, rt, body)
  if (action === 'attach') {
    await attachDraft(rt)
    return pageState()
  }
  if (action === 'activate') return activateDraft(record, rt)
  if (action === 'closeTab') return closeTab(record, rt)
  if (action === 'openDraft') return openDraft(record, rt)
  if (action === 'discard') return discardDraft(record, rt)
  if (action === 'send') return sendMessage(record, rt, body)
  if (action === 'stop') return stopDraft(record, rt)
  if (action === 'selection') return setSelection(record, rt, body)
  if (action === 'deactivateSkill') return deactivateSkill(record, rt, body)
  throw httpError(400, 'BAD_ACTION', '不认识的操作：' + String(action))
}

async function handleHttp(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: '只支持 POST' } })
    return
  }
  try {
    const body = await readJsonBody(req)
    await runtime.ready
    const value = await handleAction(body && typeof body === 'object' ? body : {})
    sendJson(res, 200, { ok: true, value })
  } catch (error) {
    const status = Number.isInteger(error && error.status) ? error.status : 500
    if (status >= 500) {
      try { runtime.ctx.logger.warn('[draft-window] ' + (error && error.stack ? error.stack : String(error))) } catch {}
    }
    sendJson(res, status, {
      ok: false,
      error: { code: (error && error.code) || 'DRAFT_WINDOW_ERROR', message: messageOf(error) },
    })
  }
}

export function apply(ctx) {
  runtime.ctx = ctx
  ctx.on('session/event', (session, event) => { onSessionEvent(session, event) })
  ctx.on('agent/assistant-stream', (payload) => { onAssistantStream(payload) })
  ctx.on('agent/status', (payload) => { onAgentStatus(payload) })
  runtime.ready = (async () => {
    try { await loadState() } catch (error) {
      try { ctx.logger.warn('[draft-window] 读取状态失败：' + messageOf(error)) } catch {}
    }
  })()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    auth: 'required',
    handler: handleHttp,
  }), 'draft-window: POST ' + ROUTE)
  ctx.effect(() => async () => {
    if (runtime.saveTimer) { clearTimeout(runtime.saveTimer); runtime.saveTimer = null }
    const runs = [...runtime.runs.values()]
    runtime.runs.clear()
    runtime.bySession.clear()
    for (const rt of runs) {
      const handle = rt.handle
      rt.handle = null
      rt.agent = null
      rt.session = null
      rt.attached = false
      if (handle) {
        try { await handle.dispose() } catch {}
      }
    }
    try { await runtime.saveChain } catch {}
  }, 'draft-window: teardown')
}
