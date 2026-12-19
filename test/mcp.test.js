/**
 * MCP 桥接层测试。
 *
 * 真源是 DSH 连接器的 `watchServers` / `saveServer` / `removeServer` / `setServerEnabled`；
 * 这里用假服务验证：列表映射、草稿保留密钥引用、增删启停、旧格式迁移与旧行清理。
 * 纯函数部分只覆盖迁移时清理旧托管块的文本形状。
 */

import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_BOOT = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-app-boot')
const ATOMIC_WRITE = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-atomic-write')

let ready = false
let mcp
let store
let home

before(async () => {
  if (!existsSync(APP_BOOT) || !existsSync(ATOMIC_WRITE)) return
  home = await import('node:os').then(({ tmpdir }) => tmpdir())
  store = await import('../lib/store.js')
  mcp = await import('../lib/mcp.js')
  ready = true
})

/** 假连接器：记录每次写操作，列表由测试直接推进。 */
function fakeConnectors(list = { available: true, revision: 'r1', servers: [] }) {
  const calls = []
  return {
    calls,
    async *watchServers(signal) {
      yield list
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    },
    async saveServer(...args) { calls.push(['saveServer', ...args]) },
    async removeServer(...args) { calls.push(['removeServer', ...args]) },
    async setServerEnabled(...args) { calls.push(['setServerEnabled', ...args]) },
  }
}

/** 造一个接好假连接器的运行时；不依赖真 profile。 */
async function makeRuntime(list) {
  const connectors = fakeConnectors(list)
  const runtime = new mcp.McpRuntime({ get: () => undefined }, { connectors, root: {} })
  runtime.attach({ connectors, root: {} })
  runtime.snapshot = list
  await Promise.resolve()
  return { runtime, connectors }
}

function view(id, name, state, raw = {}) {
  return { id, name, state, inherited: false, raw }
}

test('MCP：旧托管块按官方模板渲染，标量全部单引号', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const block = mcp.renderBlock([
    { name: 'demo', enabled: true, transport: 'stdio', command: 'node', args: ['server.js'], env: { A: '1' } },
    { name: 'web', enabled: false, transport: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' },
  ])
  assert.match(block, /^- insert:\n {4}- id: 'mcp-demo'\n {6}name: '@deepseek-ai\/dsh-mcp-client'\n {6}config:\n {8}serverName: 'demo'/m)
  assert.match(block, / {6}disabled: true\n {6}name: '@deepseek-ai\/dsh-mcp-client'/)
  assert.match(block, / {8}args:\n {10}- 'server\.js'/)
  assert.match(block, / {8}url: 'http:\/\/127\.0\.0\.1:3000\/mcp'/)
  assert.equal(mcp.renderBlock([]), '')
})

test('MCP：旧托管块合并进 patch 的四种情况', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const block = mcp.renderBlock([{ name: 'demo', enabled: true, transport: 'stdio', command: 'node' }])
  for (const empty of ['', '# 只是注释\n', '[]\n', '[]']) {
    const merged = mcp.mergeBlock(empty, block)
    assert.ok(merged.includes(block.trim()), `空形态 ${JSON.stringify(empty)} 应整份换块`)
    assert.ok(!merged.includes('[]'))
  }
  const existing = `- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent'\n\n${mcp.renderBlock([{ name: 'old', enabled: true, transport: 'stdio', command: 'node' }])}# 末尾注释\n`
  const replaced = mcp.mergeBlock(existing, block)
  assert.ok(!replaced.includes("'mcp-old'"))
  assert.ok(replaced.includes("'mcp-demo'"))
  assert.ok(replaced.includes('# 末尾注释'))
  assert.equal(mcp.mergeBlock(block, ''), '[]\n')
})

test('MCP：list 把连接器视图映射成控制面板数据，并映射状态', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const list = {
    available: true,
    revision: 'r1',
    servers: [
      view('mcp-server-demo', 'demo', 'on', { transport: 'stdio', command: 'node', args: ['server.js'] }),
      view('mcp-server-web', 'web', 'off', { transport: 'streamable-http', url: 'http://x/mcp' }),
      view('mcp-server-broken', 'broken', 'failed', { transport: 'streamable-http', url: 'http://y/mcp' }),
      { ...view('mcp-server-inherited', 'inherit', 'on', { transport: 'stdio', command: 'node' }), inherited: true },
    ],
  }
  const { runtime } = await makeRuntime(list)
  const { servers, error } = await runtime.list()
  assert.equal(error, undefined)
  assert.equal(runtime.ready, true)
  const byName = Object.fromEntries(servers.map((server) => [server.name, server]))
  assert.equal(byName.demo.status.state, 'mounted')
  assert.equal(byName.demo.managed, true)
  assert.deepEqual(byName.demo.args, ['server.js'])
  assert.equal(byName.web.status.state, 'disabled')
  assert.equal(byName.web.enabled, false)
  assert.equal(byName.broken.status.state, 'error')
  assert.equal(byName.inherit.managed, false, '其他组合层的行只读')
  await runtime.dispose()
})

test('MCP：没有连接器服务时报可读原因', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const runtime = new mcp.McpRuntime({ get: () => undefined })
  assert.equal(runtime.ready, false)
  const { servers, error } = await runtime.list()
  assert.deepEqual(servers, [])
  assert.match(error, /没有连接器服务/)
  await assert.rejects(() => runtime.save({ name: 'demo', transport: 'stdio', command: 'node' }), /没有连接器服务/)
})

test('MCP：save 用当前 revision 写进连接器，编辑保留密钥引用', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const list = {
    available: true,
    revision: 'rev-7',
    servers: [
      view('mcp-server-demo', 'demo', 'on', {
        transport: 'streamable-http',
        url: 'http://x/mcp',
        headers: { Authorization: 'Bearer ${credential:MCP_DEMO_TOKEN}', 'X-Key': '${credential:MCP_DEMO_HEADER_X_KEY}' },
      }),
    ],
  }
  const { runtime, connectors } = await makeRuntime(list)
  await runtime.save({ name: 'demo', transport: 'streamable-http', url: 'http://y/mcp', headers: { 'X-Key': '${credential:MCP_DEMO_HEADER_X_KEY}' } })
  const [op, draft, revision, id] = connectors.calls[0]
  assert.equal(op, 'saveServer')
  assert.equal(revision, 'rev-7')
  assert.equal(id, 'mcp-server-demo')
  assert.equal(draft.name, 'demo')
  assert.equal(draft.url, 'http://y/mcp')
  assert.equal(draft.auth, 'token')
  assert.equal(draft.tokenRef, 'MCP_DEMO_TOKEN')
  assert.deepEqual(draft.headers.find((row) => row.key === 'X-Key'), { key: 'X-Key', value: '', secret: true, ref: 'MCP_DEMO_HEADER_X_KEY' })
  await runtime.dispose()
})

test('MCP：delete / toggle 走连接器的行 id 与 revision', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const list = { available: true, revision: 'r2', servers: [view('mcp-server-demo', 'demo', 'on', { transport: 'stdio', command: 'node' })] }
  const { runtime, connectors } = await makeRuntime(list)
  await runtime.remove('demo')
  await runtime.setEnabled('demo', false)
  assert.deepEqual(connectors.calls[0], ['removeServer', 'mcp-server-demo', 'r2'])
  assert.deepEqual(connectors.calls[1], ['setServerEnabled', 'mcp-server-demo', false, 'r2'])
  await assert.rejects(() => runtime.remove('missing'), /没有 MCP 服务器 missing/)
  await runtime.dispose()
})

test('MCP：migrate 把旧配置写进连接器，同名跳过，并清理已迁移的旧行', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const processEnv = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  const isolated = join(home, `dcc-migrate-${Date.now()}`)
  process.env.USERPROFILE = isolated
  process.env.HOME = isolated
  process.env.DSH_HOME = isolated
  try {
    await store.writeMcp([
      { name: 'demo', transport: 'stdio', command: 'node', args: ['server.js'] },
      { name: 'mt', transport: 'streamable-http', url: 'http://192.168.1.80:8787/mcp' },
    ])
    const list = { available: true, revision: 'r3', servers: [view('mcp-server-demo', 'demo', 'on', { transport: 'stdio', command: 'node' })] }
    const { runtime, connectors } = await makeRuntime(list)
    let dropped = []
    runtime.dropLegacyRows = async (names) => { dropped = names; return names }
    runtime.legacyRows = () => [{ name: 'mt', transport: 'streamable-http', url: 'http://192.168.1.80:8787/mcp', rowId: 'mcp-mt' }]
    const result = await runtime.migrate()
    assert.deepEqual(result.added, ['mt'])
    assert.deepEqual(result.skipped, ['demo'])
    assert.deepEqual(dropped, ['mt'])
    assert.equal(connectors.calls.length, 1, '只写缺失的那台')
    assert.equal(connectors.calls[0][1].name, 'mt')
    assert.equal(connectors.calls[0][1].transport, 'streamable-http')
    assert.equal((await store.readMcp()).servers.length, 2, '旧文件保留不动')
    await runtime.dispose()
  } finally {
    process.env.USERPROFILE = processEnv.USERPROFILE
    process.env.HOME = processEnv.HOME
    process.env.DSH_HOME = processEnv.DSH_HOME
  }
})

test('MCP：withDeadline 只把超时当未完成，真实失败照样抛', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  assert.equal(await mcp.withDeadline(Promise.resolve('ok'), 1000), 'ok')
  assert.equal(await mcp.withDeadline(new Promise(() => {}), 10), undefined)
  await assert.rejects(() => mcp.withDeadline(Promise.reject(new Error('boom')), 1000), /boom/)
})
