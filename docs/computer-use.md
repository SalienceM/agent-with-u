# Codex / DeepSeek Harness 的 Computer Use

核对日期：2026-11-21。这里的 dsh 指 DeepSeek Harness。

## 会话浏览器：聊天与网页同时操作

在普通 Codex app-server 或 DeepSeek Harness 对话的输入框打开 **更多输入工具 → 会话浏览器**。桌面宽度下左侧保留对话，右侧显示执行节点上的独立网页。可以自己输入网址，也可以点击 **交给代理**，再在左侧发出浏览请求。浏览器工具在打开面板后发起的新一轮聊天中接入。点击 **接管网页**，待面板显示“你在控制”即可点击、输入、粘贴或滚动；再次交还后继续使用同一页面。已分派的网页动作可能先完成。

网页默认按右侧面板的实际宽高排版。地址栏旁可把网页缩放调到 75%–200%，两种控制模式下都能调整。代理悬停或点击时，右侧窗口会收到指针位置。紫色箭头显示落点，点击时出现短暂光圈；跳转后仍保留指针位置。

切换 Session 会保留已打开的网页。回到原会话后右栏自动展开，原页面、表单、滚动位置、缩放和控制权都能接着用。点面板上的 **独立窗口** 可把网页单独移到另一块屏幕。主窗口可以继续聊天或切到其他会话。点 **收回到会话** 或关闭独立窗口即可回到内嵌显示。

网页使用执行节点上的临时浏览器环境。明确关闭会话浏览器、归档或删除 Session、断开原工作台连接时，执行节点会释放网页。刷新原窗口或重启应用会结束这次浏览。每个执行节点最多同时保留四个会话浏览器。

两种 Backend 复用同一个按轮次授权的 MCP 工具。它从网页读取可见文字和控件坐标，在独立 Chromium 视口中输入。网页里的绘图、视频或仅有图像的控件可能需要人工接管。

从源码启动时，执行节点需安装项目依赖中的 Python Playwright，以及 Edge、Chrome 或 Chromium。非标准安装可用执行节点环境变量 `AWU_BROWSER_EXECUTABLE` 指定可执行文件绝对路径。可用已安装的 Playwright Chromium 作为后备。此模式通过浏览器自身的输入接口工作，DSH rc.3 可直接使用，无需单独的 DSH Windows 桌面 helper。通过 Relay 使用时，网页在 Session 所属执行节点加载，控制窗口接收视口画面。

在已准备相应本机运行时的环境中，设置 `AWU_TEST_SESSION_BROWSER=1` 后运行 `python -m unittest tests.test_session_browser` 可验证真实 Codex app-server、真实 DSH rc.3 与隔离网页的点击和接管。DSH 使用回环模拟模型。

## 核对结果

| 路径 | 原生能力与 AWU 原状 | 本次接入 |
| --- | --- | --- |
| Codex app-server | 本机 CLI 0.167.0。支持 MCP；AWU 原先没有传入 Backend 的 `mcpServers`。接管桌面客户端线程时，客户端私有 dynamic tools 仍不能凭线程历史取得宿主实现 | 将 MCP 配置作为本轮 thread/start/resume 的 config 覆盖。可选 CUA provider 使用独立网关，应用授权与截图显示由 AWU 接入 |
| AWU 的 dsh runner | 锁定 0.2.1-rc.3。该版本 CUA 文档仅支持 macOS；原生 MCP client 没有 elicitation capability。工具图片此前仅序列化为 JSON | 保留 runner/SDK/bridge 版本契约，用独立新版 CUA MCP 服务提供桌面能力；网关承接应用授权，原生 MCP 仍负责把截图送给模型 |
| 新版 dsh CUA | 本次 npm 查询 `latest`/`next` 均为 0.2.2-rc.5。官方源码提供 Windows/macOS provider 和 `cua-mcp` profile | 可作为两种 Backend 共用的显式选配依赖。Windows npm 包不含原生 helper，不能仅靠安装 npm 包宣称可用 |

这不是把 ChatGPT/Codex 桌面客户端的私有 Computer Use 插件复制进 AWU。没有宿主实现的原生动态工具仍返回明确不可用。

## 启用

在 **Session 所属执行节点** 准备独立 CUA 安装；它与现有 dsh 模型 runner 分开。AWU 不自动安装、升级或借用 `~/.dsh`。下面是 Windows 配置示例，路径须按实际安装替换。

1. 单独安装 `@deepseek-ai/dsh@0.2.2-rc.5`，例如：

   ```powershell
   npm install --prefix C:/Tools/dsh-cua @deepseek-ai/dsh@0.2.2-rc.5
   ```

2. 在独立 home 的 `C:/Tools/dsh-cua-home/profiles/cua-mcp/package.json` 写入：

   ```json
   {
     "name": "dsh-profile-cua-mcp",
     "private": true,
     "dependencies": {},
     "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-cua-mcp"] } }
   }
   ```

   该 profile 只包含 CUA MCP bundle，不能叠加 `dsh-base` 或复用 sdk profile 的未压缩 Session 日志目录。

3. Windows 按官方 provider 说明准备完整 standalone helper 目录，或从对应源码用 .NET 10 SDK 构建。在同目录的 `cordis.patch.yml` 设置实际路径：

   ```yaml
   - id: cua-mcp-provider-windows
     config:
       agentPreset: ptc
       screenshotTarget:
         longEdge: 2048
         maxBytes: 2097152
       helperPath: 'C:\Tools\dsh-cua-native\dsh-cua-windows.exe'
   ```

   macOS 使用对应原生 provider，并由用户授予系统辅助功能和屏幕录制权限。

4. 在 AWU 的 Codex 或 DeepSeek Harness **Backend → MCP Servers** 中增加：

   ```json
   {
     "dsh_cua": {
       "computerUse": true,
       "type": "stdio",
       "command": "C:/Program Files/nodejs/node.exe",
       "args": [
         "C:/Tools/dsh-cua/node_modules/@deepseek-ai/dsh/lib/bin.js",
         "--profile", "cua-mcp"
       ],
       "env": {
         "DSH_HOME": "C:/Tools/dsh-cua-home",
         "DSH_CUA_CONSENT": "elicit"
       }
     }
   }
   ```

   保存不会启动组件。添加 `"disabled": true` 可关闭；一个 Backend 最多一个 CUA provider。MCP 配置说明默认折叠，不增加聊天工具栏按钮。

5. 使用支持图像输入的模型，在普通聊天中发起桌面任务。Codex 使用 app-server 模式。模型先读取 `cua_get_api_reference`，再按当前平台 API 操作。Windows 需先打开目标应用；当前 provider 不支持启动应用。

启用前会启动独立服务并检查 `cua_get_api_reference`、`cua_run_code`、`cua_reset` 三个工具。缺少工具（例如 helper 未加载）时不提交模型请求。三工具齐全只是协议就绪，不能证明桌面已解锁、系统授权已完成或模型可以看图。

## 执行与展示

- 网关只监听执行节点回环地址，使用每轮随机令牌，生命周期随当前轮次结束。回环连接不走外部代理。不开额外公网端口，也不写全局 Codex 配置。
- 桌面操作发生在执行节点；从另一台电脑通过 AWU/Relay 查看聊天不改变桌面归属。SSH 接管、legacy Codex exec、text-only 与受限自动调用不会启用此路径。
- 应用授权由 provider 给出原选项，AWU 转发并回传所选原值。普通“跳过确认”不能代选授权答案；取消/不回答不会授予应用访问。只有字符串枚举 form elicitation 被接受，未知 schema/URL 授权请求取消。
- Codex 的 CUA 工具调用允许策略只配置到该 provider 的 `cua_run_code`；每个应用仍须经过网关中的独立授权。其他服务器和文件权限策略不因此改变。
- dsh 仍使用其原生 MCP 图像准入与 Files API 保护桥。启用 CUA 后强制核对图片桥资源，历史也保留 `imageInputs` 标记；不能通过这条路径绕过已有图片安全修复。
- 工具截图存到执行节点的 `skill-images`，聊天只保存短引用。原始图像仍交给模型，展示副本不缩放重编码，避免改变坐标。每个结果最多四张、每张 2 MiB；格式只接受 PNG/JPEG/WebP。
- 截图在对应工具下显示，可放大，流式结束和重载后保留。图片读请求和缓存按用户、身份代次、执行节点区分；归属未知不读取，目标离线不回退本机。展示缓存最多保留 32 张，不改变磁盘历史。
- 同一 AWU 后端进程同时只允许一个 CUA 轮次。停止会结束授权等待并关闭服务，不重放动作；清理超时会报退出未确认并保留进程内占用。该互斥不锁定其他应用、其他 AWU 进程或用户鼠标；provider 的 `dispatched` 也不等于操作结果已验证。

## 验证与尚未验收的范围

`tests/test_computer_use.py` 使用临时数据目录和无桌面能力的 MCP fixture，覆盖真实 stdio → 回环 HTTP → MCP client 往返、授权/拒绝、截图落盘/Session 重载、无令牌拒绝、工具缺失、并发互斥、等待授权时停止和端点清理，以及 Codex config 接线和不支持的调用路径。Harness 假运行时回归覆盖两轮恢复、网关轮换、图片桥要求和 text-only 不启用。

本机 Codex 0.167.0 另完成原生握手检查：独立临时 Codex home、临时目录、ephemeral thread，通过 `mcpServerStatus/list` 发现网关三个工具。未调用 `turn/start`，没有模型请求或真实桌面动作。复现命令：

```powershell
$env:AWU_TEST_NATIVE_CODEX_CUA='1'
python -m unittest tests.test_computer_use tests.test_codex_remote tests.test_codex_user_interactions tests.test_deepseek_harness_events tests.test_deepseek_harness_turn tests.test_deepseek_harness_mcp tests.test_harness_error_diagnostics -q
```

未使用生产模型、真实桌面或真实用户文件进行验收。未安装或启用新版桌面 provider。当前任务工作区缺少发行版配套 Harness bridge 资源；没有运行真实 dsh 模型 runner 的集成 smoke。前端已完成 TypeScript 检查和生产构建，未构建桌面发行包。

上游 `cua-mcp` README 自身说明：已有 macOS 的客户端测试，尚未通过该 profile 驱动 Windows 桌面的客户端验收；部分 MCP 2026 协议协商不支持其 elicitation。AWU 网关使用 Python MCP 1.x 承接 2025 form 协议，不将其改成无条件 `allow`。Windows helper 的平台限制仍适用。

## 官方资料

- [Codex App Server](https://developers.openai.com/codex/app-server/)（当前跳转 ChatGPT Learn；双向 JSON-RPC、MCP、动态工具宿主边界）
- [DSH 0.2.1-rc.3 CUA](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.3/packages/experimental/cua/README.md)
- [DSH Computer Use 子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/computer-use.md)
- [独立 CUA MCP 服务](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/cua-mcp/README.md)
- [Windows provider 与限制](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/cua-windows/README.md)

`master` 链接会变化；上述结论记录本次核对时的内容。
