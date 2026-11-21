# Proposal

## Why

Codex app-server 的同一连接会交错发送主代理和子代理事件，AWU 当前未校验通知所属的 thread/turn，导致子代理正文进入主回答、子代理结束触发提前关闭连接，主代理尚未生成最终答复就被中断。2026-11-19 的只读排查在 Codex CLI 0.167.0、`gpt-6.2-astra` 与 `gpt-6-astra` 两次异常中发现相同特征，并用合成事件复现；需要修复应用的运行归属判定，而非依赖更换模型。

## What Changes

- 将一次 app-server 调用绑定到已确认的主 thread、主 turn 和连接实例；正文、思考、工具、错误及用量分别按协议声明的归属处理。
- 只有匹配主运行的明确终态才能结束正常读取；子代理、其他线程和同线程旧轮次的结束事件不能关闭主运行，也不能发布主回答完成。
- 子代理正文不拼入用户看到或持久化的主回答。保留主线程发出的子代理活动摘要与既有工具通道，不在本次引入新的子代理工作台。
- 显式传递完成、失败、中断和协议异常结果，保留部分正文；`done` 只负责结束流式展示，不能替代成功证据。
- 对匹配主运行的消息条目，核对流式累计文本与完成全文：仅补齐已验证的缺失后缀，重复完成不重复输出；不一致时明确失败，不猜测拼接。
- 保留单 stdout reader、原请求 ID 的问答/审批响应、`turn/steer` 串行控制及原生 thread 续接；不因通知过滤丢弃需要响应的 JSON-RPC 请求。
- 增加主子事件交错、迟到事件、异常终态、正文补齐和持久化结果的隔离回归，使用合成消息和临时数据目录。

## Capabilities

### New Capabilities

- `codex-turn-event-isolation`：Codex app-server 主运行归属、消息投影、终态判定、完成全文核对及控制交互隔离。

### Modified Capabilities

无。现有 `codex-backend-model-catalog` 只管理模型候选；既有 Markdown 渲染变更处理已接收正文的展示，本次不改变其要求。

## Impact

- 主要实现边界：`src/backend/codex_office.py`；按需要提取小型协议归属/消息累计组件，避免在前端用文本规则修补错误归属。
- 协作边界：`codex_app_server.py` 的连接清理、`codex_user_interactions.py` 的原生身份检查、`bridge_ws.py` 的结果/错误/持久化收口和用量账本；保持既有 API 形状，优先使用已有 `success`、`stopReason`、`error` 字段。
- 适用传输：普通本机 app-server、node 接管和既有 SSH app-server；不改变旧 `codex exec`、其他 Backend、模型配置、权限设置或客户端节点路由。
- 测试与文档：Codex 协议 fixture、`test_codex_remote.py`、原生问答/环境/流式/用量相关回归，以及 `AGENTS.md` 的运行边界说明。
- 无新增依赖、数据库或历史迁移。部署、发布、自动重试生产问题轮次和修改历史回答不在本变更范围；没有生成的主代理最终正文不能靠本修复恢复。
