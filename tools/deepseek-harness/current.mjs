// rc.5 发布包内的 SDK 和插件从已校验的 CLI 安装加载，桌面端无需再捆绑原生运行时。
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installBridge } from './bridge.mjs'
import { createBoundedJsonlIO } from './jsonl-io.mjs'

const scope = resolve(process.argv[1], '../../..')
const load = name => import(pathToFileURL(resolve(scope, name, 'lib/index.js')).href)
const [serverModule, protocol, mcp, catalog, llm] = await Promise.all([
  'dsh-sdk-jsonrpc-server', 'dsh-sdk-protocol', 'dsh-mcp-client', 'dsh-llm-deepseek', 'dsh-llm',
].map(load))

export const name = 'awu-sdk-bridge'
export const inject = ['agents', 'workingDirectory', 'systemPrompt', 'tools', 'skills', 'llm']
export function apply(ctx, config) {
  const framed = createBoundedJsonlIO(process.stdin, process.stdout, () => {
    transport.close()
    process.exitCode = 1
    setImmediate(() => process.exit(1))
  })
  const transport = new protocol.JsonRpcLineTransport(framed.input, framed.output)
  const server = new serverModule.HarnessSdkJsonRpcServer(ctx, transport, { maxTokensAsSuccess: false })
  ctx.provide('sdkSessionActivation', { ready: true })
  const dispose = installBridge(ctx, transport, server, config, process, {
    runtime: { runtimeVersion: '0.2.2-rc.5', sourceCommit: '9c2670d3bce5275e0d1610272958121af87787bb' },
    imageCatalogProtocol: { parseModelListing: catalog.parseModelListing, resolveListedCatalog: catalog.resolveListedCatalog,
      clientVersion: llm.APP_IDENTITY.version },
    createUserMessage: llm.createUserMessage,
    mountMcp: async options => { await ctx.plugin(mcp, options) },
  })
  ctx.effect(() => {
    transport.start()
    framed.start()
    return async () => { try { await dispose() } finally { framed.close() } }
  }, 'awu.jsonrpc.serve')
}
