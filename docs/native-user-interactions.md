# 原生提问兼容记录

Computer Use 的应用授权另见 [Computer Use 接入](computer-use.md)。它使用独立 CUA MCP 网关的 form elicitation，不是给锁定 Harness SDK 编造通用问答协议；原生 `questions=false` 保持不变。

此表记录 `add-session-collaboration-and-input-workflows` 的协议核对与隔离测试，不代表生产模型验收。

| 通道 | 核对版本与协议 | 当前实现与限制 | 证据 |
| --- | --- | --- | --- |
| Codex app-server，本机/node/既有 SSH | codex-cli 0.166.0；`item/tool/requestUserInput` | 多题、单选、自由文本、保密输入；无已验证 skip/default、多选字段。原问题保留真实 request/thread/turn ID。单 stdout reader，等待答案不阻塞其他问题 | `tests/fixtures/codex-0.166.0/` 为 `codex app-server generate-json-schema --experimental` 原始输出；`test_codex_user_interactions.py` 并发双题及原 approval 回归 |
| Claude Agent SDK | claude-agent-sdk 0.2.115；Claude Code 2.1.85 | `can_use_tool` 返回 `PermissionResultAllow(updated_input=...)`；问题正文为答案键、多选逗号分隔。普通输入也使用 streaming prompt。默认权限模式和 AskUserQuestion PreToolUse ask hook 避免 callback 被 bypass/允许规则遮蔽 | `claude-2.1.85-questions.json` 保存本机 CLI 内嵌 schema 原文片段及 SHA256；SDK types.py / _internal/query.py 的 updatedInput 序列化；`test_claude_user_interactions.py` 真实 SDK 类型、跨线程回调 |
| Claude 官方 CLI | Claude Code 2.1.85 stream-json control 协议 | 同一进程保留 stdin；initialize 完成后发送输入；`can_use_tool` → `control_response`，无第二个 stdout reader；未知 control 请求显式失败。维持 CLI 模式和原认证环境 | 同上 schema；SDK subprocess_cli.py / query.py 的 stdio 协议；独立 `claude_question_cli.py` fixture 验证答案实际被对端读取 |
| Qwen SDK | SDK 0.1.0rc0 + CLI 0.14.0 | SDK 虽传 updatedInput，CLI ProceedOnce 未把 answers payload 传给问题工具。不能宣称问答可用；需要保留普通下一轮文字回答 | `qwen-0.14.0-questions.json` 为安装包 cli.js 两个原始方法与 SHA256 |
| Codex 旧 exec | codex-cli 0.166.0 `exec --help`；现有 JSONL stdout + 初始 stdin prompt | 不具有本应用已接通的双向回答链，保留原模式，最终回复提问、下一轮文字回答 | `codex-0.166.0/exec-help.txt`；运行能力与原生请求通道分开声明 |
| Harness | 外部 npm 0.2.1-rc.3，commit `1f81c047fc48fa190a683e469daa699857e9afe8` | `ApprovalOutcome` 仅 allowed-once/rejected/cancelled/unavailable；SDK protocol/agent 未发现独立问题/answers 事件。AWU capabilities 明确 questions=false；普通下一轮回复 | 锁定包 `dsh-user-approval/lib/types/types.d.ts` 原文在 `harness-0.2.1-rc.3-approval.d.ts`；既有桥接身份/超时/重放测试通过，未修改安装包 |
| API 工具聊天 | AWU `awu_ask_user/v1` | 仅现有 OpenAI-compatible/Anthropic 工具循环注入，支持多题、单/多选、自由文本；返回显式 skipped/cancelled，不能据此授权产品操作。Poe、无工具、text_only 不注入 | `test_api_user_questions.py` 的 fake provider 多 call ID / 下一次请求内容核对；原生图片路由保持无此能力 |

Claude 当前不支持在卡片呈现 option.preview 的 HTML/Markdown 专用预览；问题文字、标签、说明和多选含义保留。保密字段仅在原协议声明时使用。推荐项不作为默认用户答案。

交互 sidecar 只保存非秘密答案，使用 owner/executor/Session/消息/原生运行/请求组成身份。重启不恢复原生 future、不重发答案。`transport_write` 仅证明写入响应通道；SDK/旧 bool 兼容层的 `callback_return` 仅证明返回给调用方，都不是后续任务完成证明。

`node tests/test_qwen_question_contract.mjs` 实际执行提取的两个未修改方法，复现 updatedInput 已改变但 userAnswers 仍为空；拒绝响应关闭原 confirmation。因此目前保留 Qwen 问题工具禁用，并在界面显示具体原因。

浏览器验收使用隔离空页面和 fake API。默认测试服务健康检查在当前代理环境下超时；使用本任务启动的 Vite 与 `NO_PROXY=127.0.0.1,localhost` 后执行，不连接生产 AWU 节点。

手动测试必须使用独立测试用户目录。上述 fixture 测试不连接模型、不读取生产 Session。Backend 或版本不在已验证矩阵中时，不以本文推断新的 skip/default 能力。

2026-11-06 独立目录 smoke：`python scripts/smoke_collaboration_native.py` 实际启动 Codex 0.166.0 app-server，initialize 成功且 thread/list 为空；Claude 2.1.85、Qwen 0.14.0 的版本命令通过。Harness `--version` 退出 0 但没有版本正文，因此只记录可启动进程，不能视为协议或问答通过。SSH 未指定测试目标，所有生产模型调用均未执行。Codex 对临时目录的 PATH helper 提示不影响本次握手，但本测试不覆盖该 helper 的工具执行。

## Codex 主运行事件隔离（2026-11-20）

`fix-codex-root-turn-event-isolation` 修复了子代理结束提前关闭主连接、子正文混入主回答的问题。
归属由本次连接的 `thread/start` / `thread/resume` 和 `turn/start` 返回值确定；
通知按 thread/turn 核对，不能根据模型名、item ID 或到达顺序推断。
同线程旧轮通知也被排除。Codex app-server 的派发、等待等操作各自显示结果，同一主轮内每个子线程单独更新一张状态卡。例如派发已完成时，子线程仍可显示运行中。主轮结束后，缺少终态的卡片显示最后观测到的状态。旧会话按各条记录保留的原生元信息显示。子代理正文和 prompt 不写入这些卡片。

| 边界 | 当前行为 |
| --- | --- |
| 原生问答及命令/文件审批 | 先按原 request ID 独立分派，核对主运行后交给原交互通道；等待不占用 stdout reader，停止后不发送迟到答案或授权 |
| 非主、身份缺失或未知审批/问答请求 | 对原请求显式拒绝或报告不支持，主运行的审批和问答保留原归属 |
| 子代理/旧轮终态 | 继续读取主事件，不清理主连接或取消主待答问题 |
| 主 completed | 仅在无已保留的不可恢复错误时成功；原生 `willRetry=true` 的恢复不触发 AWU 重发 |
| failed / interrupted / EOF / 协议冲突 | 保留已有主正文及原生绑定，明确失败或中断；`done` 只结束流式展示 |
| 完成全文 | 无片段时输出一次；相等时去重；当前条目的已知前缀只补后缀；冲突或跨正文/工具位置的补齐明确报错，不猜测替换 |
| 正文顺序 | 新工具卡或后一条消息的非空正文会推进显示位置。已有工具卡的结果回填、重复开始、下一条消息的空占位不改变正文位置。若补写仍会跨越已显示的内容，保留原文并报告 `text_order_conflict`。 |
| 用量 | 仅接收主线程累计值，存在 turnId 时也核对轮次，继续按原账本做差，不自行汇总子线程 |
| 新增诊断 | 每次调用汇总有限的方法/原因类别及计数，不记录正文、思考、工具参数或凭据 |

协议证据来自独立临时 `CODEX_HOME` 下的 Codex CLI **0.167.0** schema 生成，
保存在 `tests/fixtures/codex-0.167.0/`，含源文件 SHA-256 和字段摘录。
0.166.0 仅对照了既有问答 fixture 的身份字段，未宣称全部通知均已验证。
0.167.0 的用量通知要求 turnId；仅线程累计的兼容分支不代表该版本会省略此字段。

### 本轮子代理

点击助手回答上的「本轮子代理」或点具体子代理卡片的「查看活动」。面板按原生主轮列出代理，可切换查看分派任务、工具操作和结果。命令可展开查看命令行与输出片段。选中的活动轮次每四秒按需刷新，关闭面板后停止刷新。历史记录只读，早期只有状态的卡片仍可打开。

面板按原执行节点、Session、助手消息、主轮和子线程定位。子轮的父线程及 `rootTurnId` 由原生服务核对。面板最多展示最近八个子轮中的六十条活动。v2 状态事件省略派发正文时，执行节点可按原生调用 ID 和轮次在本机主线程日志末尾八 MiB 内补取任务。SSH 模式只使用远端原生接口，可见内容取决于该接口保留的字段。

| 面板操作 | 回执含义 |
| --- | --- |
| 发送消息 | 支持直接输入的活动子轮接受了定向 `turn/steer` |
| 请主代理转发 | 多代理 v2 拒绝直接输入时，主轮接受了转发给指定路径的请求；子代理是否收件仍待核实 |
| 中断此代理 | 原生服务接受了该子轮的 `turn/interrupt`，面板随后读取终态 |

回执和草稿按子代理区分。相同操作标识在活动主轮内去重。丢失回执显示「未确认」。原生读写共用活动连接的唯一 reader，子代理正文、工具活动和结果仅在详情面板展示。

回归命令：

```text
python -m unittest tests.test_codex_event_isolation tests.test_codex_remote tests.test_codex_user_interactions tests.test_codex_office tests.test_codex_environment tests.test_session_switch_streaming tests.test_workbench_stream tests.test_token_usage_bridge tests.test_loop_environment_integration.AdapterGateTests -q
```

结果：**93 项通过**。新增用例先在旧实现复现子完成截断、缺失后缀和中断结果错误；
修复后分阶段验证子完成时连接仍开着，再放行主最终正文。真实 Bridge + 临时 SessionStore
核对落盘正文、错误、历史保持和一次可见终态；交互用例覆盖待答问题/审批期间子完成、引导及停止。
本机/node/SSH 仅使用 fake transport 参数化验证，未调用生产模型、连接真实 SSH 或恢复生产线程。
原生 JSON-RPC 的排队读取、原环境预检与未知退出保护也纳入回归。

额外运行完整 `test_loop_environment_integration` 时有两项既有测试桩失败：
`test_actual_fault_preserves_normal_blocked_or_one_real_failure` 的假 store 缺少 `get_meta`，
`test_environment_wait_is_not_model_failure_or_attempt` 的假 Bridge 缺少 `_session_store`。
两项均发生在现有回收站 admission guard，使用 Git HEAD 的修改前 Codex 模块加载运行仍复现相同异常。
未改动这些无关测试或回收站实现，不将这次扩展检查描述为全绿。

本修复需更新**执行端**代码才会作用于后续调用，单独刷新客户端不够。
没有数据迁移，也不会自动重试历史轮次；被提前中断而未生成的最终正文无法恢复。
本次交付不包含发布、安装或生产线程验证。
