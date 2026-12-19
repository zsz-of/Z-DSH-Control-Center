/**
 * MCP 桥接层：以 DSH 连接器（`ctx.connectors`）为真源。
 *
 * 新版 DSH 把自定义 MCP 服务器收进「连接器」：每一行是
 * `@deepseek-ai/dsh-mcp-manager/server`，由官方 `connectors` 服务统一读写，
 * 工具注入也由 MCP 管理器 / 连接器负责。本插件不再自己写
 * `@deepseek-ai/dsh-mcp-client` 行，也不做 MCP 的上下文注入——那会造成同一台
 * 服务器被注入两次。
 *
 * 这里只做两件事：
 * 1. **显示**：订阅 `connectors.watchServers()`，把连接器的服务器映射成控制面板的数据；
 * 2. **桥接**：控制面板 / Agent 工具里新增或迁移的服务器，通过
 *    `saveServer()` / `migrate()` 写进连接器；旧格式（`~/.dsh/mcp.json` 与本插件
 *    早先在 profile patch 里写的 `@deepseek-ai/dsh-mcp-client` 行）迁移成功后，
 *    旧行会被移除，避免新旧两套同时注入。
 *
 * 规则注入仍然由 `index.js` 的 `agent/pre-step` 负责——那是用户规则，不是 MCP 工具。
 *
 * @module z-dsh-control-center/mcp
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { composeEntries, readProfilePatches, reconcileProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { MCP_FILE } from './paths.js'
import { normalizeServer, readMcp } from './store.js'

/** 旧格式：本插件早先写进 profile patch 的官方 MCP 客户端行。 */
export const LEGACY_MCP_MODULE = '@deepseek-ai/dsh-mcp-client'
/** 旧行的 id 前缀。 */
export const LEGACY_ROW_PREFIX = 'mcp-'
/** 旧托管块起止标记（迁移时用来定位并清理）。 */
const BLOCK_BEGIN = '# >>> z-dsh-control-center: MCP 服务器（本块由控制中心生成，请勿手工编辑） >>>'
const BLOCK_END = '# <<< z-dsh-control-center: MCP 服务器 <<<'
/** `- id: mcp-xxx` 行（只在本模块早先生成的缩进形状里匹配）。 */
const ROW_ID_PATTERN = /^\s*-\s+id:\s*'?(mcp-[A-Za-z0-9_-]+)'?\s*$/gm
const PATCH_LABEL = 'profile 的 cordis.patch.yml'
const FIBER_ACTIVE = 2

/** 一次变更最多等多久；连接器自己会重载，这里只用于给调用方一个边界。 */
export const SETTLE_MS = 15000

/**
 * 等一个 promise，但最多等 `ms` 毫秒；超时返回 `undefined`。
 *
 * @param promise - 被等待的操作。
 * @param ms - 等待上限。
 * @returns 操作结果，或超时时的 `undefined`。
 */
export async function withDeadline(promise, ms) {
  promise.catch(() => {})
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))])
}

/** YAML 标量：数字、布尔，其余单引号字符串。 */
function scalar(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return `'${String(value).replace(/'/g, "''")}'`
}

/** 旧行的 id。 */
export function rowId(name) {
  return `${LEGACY_ROW_PREFIX}${name}`
}

/** 把一台旧格式的服务器渲染成 `- insert:` 补丁（仅供清理旧块时保持形状）。 */
function renderRow(server) {
  const config = { serverName: server.name, transport: server.transport }
  if (server.transport === 'stdio') {
    config.command = server.command
    config.args = server.args ?? []
    if (Object.keys(server.env ?? {}).length > 0) config.env = server.env
    if (server.cwd !== undefined) config.cwd = server.cwd
  } else {
    config.url = server.url
    if (Object.keys(server.headers ?? {}).length > 0) config.headers = server.headers
  }
  if (server.toolCallTimeoutMs !== undefined) config.toolCallTimeoutMs = server.toolCallTimeoutMs
  if (server.failOnStartupError === true) config.failOnStartupError = true
  const lines = [
    '- insert:',
    `    - id: ${scalar(rowId(server.name))}`,
    ...(server.enabled === false ? ['      disabled: true'] : []),
    `      name: ${scalar(LEGACY_MCP_MODULE)}`,
    '      config:',
  ]
  for (const [key, value] of Object.entries(config)) {
    if (Array.isArray(value)) {
      if (value.length === 0) continue
      lines.push(`        ${key}:`)
      for (const item of value) lines.push(`          - ${scalar(item)}`)
      continue
    }
    if (value !== null && typeof value === 'object') {
      lines.push(`        ${key}:`)
      for (const [childKey, childValue] of Object.entries(value)) lines.push(`          ${String(childKey)}: ${scalar(childValue)}`)
      continue
    }
    lines.push(`        ${key}: ${scalar(value)}`)
  }
  return `${lines.join('\n')}\n`
}

/** 渲染旧托管块；空数组表示整块删除。 */
export function renderBlock(servers) {
  if (servers.length === 0) return ''
  return `${BLOCK_BEGIN}\n${servers.map(renderRow).join('')}${BLOCK_END}\n`
}

/** 去掉空行与注释后的实质内容。 */
function substance(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .join('\n')
    .trim()
}

/** 把旧托管块合进 patch 文本。 */
export function mergeBlock(text, block) {
  const begin = text.indexOf(BLOCK_BEGIN)
  if (begin >= 0) {
    const end = text.indexOf(BLOCK_END, begin)
    if (end < 0) throw new Error(`${PATCH_LABEL} 里的 MCP 托管块缺少结束标记，请手工修复后再试`)
    const merged = `${text.slice(0, begin)}${block}${text.slice(end + BLOCK_END.length)}`
    return substance(merged) === '' ? '[]\n' : merged.replace(/^\n+/, '')
  }
  if (substance(text) === '' || substance(text) === '[]') return block === '' ? '[]\n' : block
  const base = text.endsWith('\n') ? text : `${text}\n`
  return block === '' ? base : `${base}\n${block}`
}

/** 读旧托管块里的行 id。 */
function blockRowIds(text) {
  const begin = text.indexOf(BLOCK_BEGIN)
  if (begin < 0) return []
  const end = text.indexOf(BLOCK_END, begin)
  const region = end < 0 ? text.slice(begin) : text.slice(begin, end)
  return [...region.matchAll(ROW_ID_PATTERN)].map((match) => match[1])
}

/** 把 loader 行读成旧格式服务器条目。 */
function entryToServer(entry) {
  const config = entry?.options?.config ?? {}
  const fallback = String(entry?.options?.id ?? '').replace(LEGACY_ROW_PREFIX, '')
  const server = {
    name: String(config.serverName ?? fallback),
    enabled: entry?.disabled !== true,
    transport: config.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
  }
  if (server.transport === 'streamable-http') {
    server.url = config.url
    server.headers = config.headers ?? {}
  } else {
    server.command = config.command
    server.args = Array.isArray(config.args) ? config.args : []
    server.env = config.env ?? {}
    if (config.cwd !== undefined) server.cwd = config.cwd
  }
  if (config.toolCallTimeoutMs !== undefined) server.toolCallTimeoutMs = config.toolCallTimeoutMs
  if (config.failOnStartupError === true) server.failOnStartupError = true
  return server
}

/** 表单草稿的一行；`${credential:REF}` 还原成 secret 行，保存时保留引用。 */
function draftRows(record, baseRows = []) {
  const base = new Map(baseRows.map((row) => [row.key, row]))
  return Object.entries(record ?? {}).map(([key, raw]) => {
    const value = typeof raw === 'string' ? raw : String(raw ?? '')
    const match = /^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)
    const previous = base.get(key)
    return match === null
      ? { key, value, secret: previous?.secret === true, ...(previous?.ref === undefined ? {} : { ref: previous.ref }) }
      : { key, value: '', secret: true, ref: match[1] }
  })
}

/** 从已保存的新格式配置还原草稿（保留令牌 / OAuth / 密钥引用）。 */
export function draftFromRaw(name, raw) {
  const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const headers = record.headers !== null && typeof record.headers === 'object' && !Array.isArray(record.headers) ? record.headers : {}
  const authorization = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization')
  const bearer = authorization === undefined ? null : /^Bearer \$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(String(headers[authorization] ?? ''))
  const oauth = record.oauth !== null && typeof record.oauth === 'object' && !Array.isArray(record.oauth) ? record.oauth : {}
  const otherHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) => bearer === null || key !== authorization))
  return {
    name,
    transport: record.transport === 'stdio' ? 'stdio' : 'streamable-http',
    url: typeof record.url === 'string' ? record.url : '',
    headers: draftRows(otherHeaders),
    command: typeof record.command === 'string' ? record.command : '',
    args: Array.isArray(record.args) ? record.args.map((value) => String(value)) : [],
    env: draftRows(record.env),
    cwd: typeof record.cwd === 'string' ? record.cwd : '',
    auth: bearer !== null ? 'token' : record.oauth !== undefined ? 'oauth' : 'none',
    token: '',
    ...(bearer === null ? {} : { tokenRef: bearer[1] }),
    clientId: typeof oauth.clientId === 'string' ? oauth.clientId : '',
    scope: typeof oauth.scope === 'string' ? oauth.scope : '',
  }
}

/** 一台新服务器的空草稿。 */
function emptyDraft(name) {
  return {
    name, transport: 'streamable-http', url: '', headers: [], command: '', args: [], env: [], cwd: '',
    auth: 'none', token: '', clientId: '', scope: '',
  }
}

/** 连接器的服务器视图 → 控制面板的数据形状。 */
export function viewToServer(view) {
  const raw = view.raw !== null && typeof view.raw === 'object' && !Array.isArray(view.raw) ? view.raw : {}
  const transport = raw.transport === 'stdio' ? 'stdio' : 'streamable-http'
  const server = {
    name: String(view.name),
    rowId: String(view.id),
    enabled: view.state !== 'off',
    managed: view.inherited !== true,
    transport,
    status:
      view.state === 'on'
        ? { state: 'mounted' }
        : view.state === 'off'
          ? { state: 'disabled' }
          : { state: 'error', error: String(view.error ?? '连接器未报告原因') },
    raw,
  }
  if (transport === 'stdio') {
    server.command = typeof raw.command === 'string' ? raw.command : ''
    server.args = Array.isArray(raw.args) ? raw.args.map(String) : []
    server.env = raw.env !== null && typeof raw.env === 'object' && !Array.isArray(raw.env) ? raw.env : {}
    if (typeof raw.cwd === 'string') server.cwd = raw.cwd
  } else {
    server.url = typeof raw.url === 'string' ? raw.url : ''
    server.headers = raw.headers !== null && typeof raw.headers === 'object' && !Array.isArray(raw.headers) ? raw.headers : {}
  }
  if (typeof raw.toolCallTimeoutMs === 'number') server.toolCallTimeoutMs = raw.toolCallTimeoutMs
  return server
}

/**
 * MCP 桥接运行时。
 *
 * 只有 `ctx.connectors` 是读写真源；profile patch 只在迁移旧行时短暂使用。
 */
export class McpRuntime {
  /** @param ctx - 插件上下文；@param options - 测试接缝。 */
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.connectors = options.connectors
    this.profileContext = options.profileContext
    this.root = options.root
    this.snapshot = { available: false }
    this.status = new Map()
    this.onSettled = undefined
    this.controller = undefined
    this.following = undefined
  }

  /** 连接器服务已接上且能管理自定义服务器。 */
  get ready() {
    return this.connectors !== undefined && this.snapshot.available === true
  }

  /** profile patch 的路径（界面「打开配置」用）。 */
  get patchPath() {
    return this.profileContext?.patchPath
  }

  /** 当前列表 revision；变更操作必须带上它。 */
  get revision() {
    return this.snapshot.available === true ? this.snapshot.revision : ''
  }

  /** 接上连接器服务并开始订阅列表。 */
  attach({ connectors, profileContext, root }) {
    this.connectors = connectors
    this.profileContext = profileContext ?? this.profileContext
    this.root = root ?? this.root
    this.watch()
  }

  /** 旧测试接缝名。 */
  connect(options) {
    this.attach(options)
  }

  /** 订阅连接器列表；每次变化都通知界面刷新。 */
  watch() {
    if (this.connectors === undefined || this.controller !== undefined) return
    const controller = new AbortController()
    this.controller = controller
    this.following = (async () => {
      try {
        for await (const list of this.connectors.watchServers(controller.signal)) {
          this.snapshot = list ?? { available: false }
          this.status.delete('__sync__')
          this.onSettled?.()
        }
      } catch (error) {
        if (controller.signal.aborted) return
        this.status.set('__sync__', { state: 'error', error: `连接器 MCP 列表中断：${error?.message ?? String(error)}` })
        this.onSettled?.()
      }
    })()
  }

  /** 读 profile patch 文本；文件不存在时给 `[]`。 */
  async readPatch() {
    if (this.patchPath === undefined) throw new Error('当前组合没有可写的 profile patch')
    try {
      return await readFile(this.patchPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return '[]\n'
      throw error
    }
  }

  /** 读连接器列表；失败时返回可读原因而不是空列表。 */
  async list() {
    if (this.connectors === undefined) {
      return { servers: [], error: '当前组合没有连接器服务（请启用 Connectors 插件）' }
    }
    if (this.snapshot.available !== true) {
      return { servers: [], error: '连接器暂时无法管理自定义 MCP 服务器：profile 缺少配置编辑器、插件管理器、凭据服务或 MCP 管理器' }
    }
    return { servers: this.snapshot.servers.map(viewToServer) }
  }

  /** 变更前的安全检查。 */
  require() {
    if (this.connectors === undefined) throw new Error('当前组合没有连接器服务（请启用 Connectors 插件）')
    if (this.snapshot.available !== true) throw new Error('连接器暂时无法管理自定义 MCP 服务器')
  }

  /** 从现有行 + 用户输入组装草稿；保留令牌、OAuth 与密钥引用。 */
  async draftFor(input, existing) {
    const server = normalizeServer(input)
    const base = existing?.raw !== undefined ? draftFromRaw(server.name, existing.raw) : emptyDraft(server.name)
    const isStdio = server.transport === 'stdio'
    return {
      ...base,
      name: server.name,
      transport: server.transport,
      url: isStdio ? '' : server.url,
      headers: isStdio ? [] : draftRows(server.headers, base.headers),
      command: isStdio ? server.command : '',
      args: isStdio ? server.args : [],
      env: isStdio ? draftRows(server.env, base.env) : [],
      cwd: isStdio ? server.cwd ?? '' : '',
    }
  }

  /** 按名字找一行；找不到时给出可读错误。 */
  async rowOf(name) {
    const { servers, error } = await this.list()
    if (error !== undefined) throw new Error(error)
    const found = servers.find((server) => server.name === name)
    if (found === undefined) throw new Error(`连接器里没有 MCP 服务器 ${name}`)
    return found
  }

  /** 新增或更新一台服务器：写入连接器，由它负责挂载与工具注入。 */
  async save(input) {
    this.require()
    const server = normalizeServer(input)
    const { servers } = await this.list()
    const existing = servers.find((item) => item.name === server.name)
    const draft = await this.draftFor(input, existing)
    await this.connectors.saveServer(draft, this.revision, existing?.rowId)
    return []
  }

  /** 删除一台服务器（连接器连 OAuth 授权与密钥一起清理）。 */
  async remove(name) {
    this.require()
    const row = await this.rowOf(name)
    await this.connectors.removeServer(row.rowId, this.revision)
    return []
  }

  /** 启用 / 停用一台服务器。 */
  async setEnabled(name, enabled) {
    this.require()
    const row = await this.rowOf(name)
    await this.connectors.setServerEnabled(row.rowId, enabled === true, this.revision)
    return []
  }

  /** 旧 `~/.dsh/mcp.json` 里还有哪些服务器。 */
  async legacy() {
    return readMcp()
  }

  /** 旧格式 profile patch 里的 `@deepseek-ai/dsh-mcp-client` 行。 */
  legacyRows() {
    if (this.profileContext === undefined) return []
    try {
      const layers = readProfilePatches('dsh', this.profileContext)
      return composeEntries([layers])
        .filter((row) => row?.name === LEGACY_MCP_MODULE)
        .map((row) => ({ ...entryToServer({ options: row, disabled: row.disabled }), rowId: String(row.id ?? '') }))
    } catch {
      return []
    }
  }

  /** 把已经迁移成功的旧行从托管块里删掉，避免新旧两套同时注入。 */
  async dropLegacyRows(names) {
    if (this.patchPath === undefined || names.length === 0) return []
    const before = await this.readPatch()
    const blockIds = new Set(blockRowIds(before))
    const remaining = this.legacyRows().filter((server) => blockIds.has(server.rowId) && !names.includes(server.name))
    const block = renderBlock(remaining)
    const run = async () => {
      await withFileLock(join(this.profileContext.dir, 'package.json'), async () => {
        await writeFileAtomic(this.patchPath, mergeBlock(before, block), { mode: 0o600 })
      })
      const patches = readProfilePatches('dsh', this.profileContext)
      await reconcileProfilePatches(this.root, patches, 'dsh', [])
    }
    const hmr = this.ctx?.get?.('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
    return names
  }

  /**
   * 把旧格式服务器搬进连接器：
   * - `~/.dsh/mcp.json` 的条目；
   * - 本插件早先写进 profile patch 的旧行。
   * 同名（连接器里已有）跳过；迁移成功后清理旧行；旧文件保留不动。
   */
  async migrate() {
    const { servers: legacyServers, error } = await readMcp()
    if (error !== undefined) return { added: [], skipped: [], failed: [], error }
    this.require()
    const { servers } = await this.list()
    const preexisting = new Set(servers.map((server) => server.name))
    const existing = new Set(preexisting)
    const candidates = [...legacyServers, ...this.legacyRows()]
    const added = []
    const skipped = []
    const failed = []
    for (const candidate of candidates) {
      if (preexisting.has(candidate.name)) {
        if (!skipped.includes(candidate.name)) skipped.push(candidate.name)
        continue
      }
      // 同一台服务器同时出现在旧文件和旧行里：只写一次。
      if (existing.has(candidate.name)) continue
      try {
        const draft = candidate.raw !== undefined
          ? draftFromRaw(candidate.name, candidate.raw)
          : { ...emptyDraft(candidate.name), ...this.legacyDraft(candidate) }
        await this.connectors.saveServer(draft, this.revision)
        added.push(candidate.name)
        existing.add(candidate.name)
      } catch (cause) {
        failed.push({ name: candidate.name, error: cause?.message ?? String(cause) })
      }
    }
    // 同一台服务器可能同时来自旧文件和旧行：迁移成功后旧行也要清掉。
    const migratedOldRows = candidates
      .filter((candidate) => added.includes(candidate.name) && candidate.rowId !== undefined)
      .map((candidate) => candidate.name)
    await this.dropLegacyRows(migratedOldRows)
    return { added, skipped, failed }
  }

  /** 旧服务器条目 → 新格式草稿字段（不含身份与认证）。 */
  legacyDraft(server) {
    const isStdio = server.transport === 'stdio'
    return {
      transport: server.transport,
      url: isStdio ? '' : server.url ?? '',
      headers: isStdio ? [] : draftRows(server.headers ?? {}),
      command: isStdio ? server.command ?? '' : '',
      args: isStdio ? server.args ?? [] : [],
      env: isStdio ? draftRows(server.env ?? {}) : [],
      cwd: isStdio ? server.cwd ?? '' : '',
      ...(typeof server.toolCallTimeoutMs === 'number' ? { toolCallTimeoutMs: server.toolCallTimeoutMs } : {}),
    }
  }

  /** 批量写入（保留给工具兼容）：逐台交给连接器，不再整块重写 patch。 */
  async replaceAll(servers) {
    const results = []
    for (const input of servers) {
      try {
        await this.save(input)
        results.push({ name: input.name, ok: true })
      } catch (error) {
        results.push({ name: input.name, ok: false, error: error?.message ?? String(error) })
      }
    }
    return results
  }

  /** 连接器自己会重载；这里只触发一次界面重拉。 */
  async sync() {
    this.onSettled?.()
    return []
  }

  /** 旧接口：MCP 挂载归连接器，插件退出时只停掉订阅。 */
  async dispose() {
    this.controller?.abort()
    this.controller = undefined
    await this.following
    this.following = undefined
  }
}
