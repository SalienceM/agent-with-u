# Tasks

## 1. Protocol Fixtures

- [x] 1.1 核对已安装 Codex CLI 的相关 JSON schema 与既有 `tests/fixtures/codex-0.166.0/`，记录实际版本及通知、交互请求的 thread/turn/item 字段，仅保存本修复需要的最小版本化证据；验证字段表有可追溯 schema 来源，操作使用独立测试 home，不启动模型或续接生产线程。
- [x] 1.2 修正 `tests/test_codex_remote.py` 中缺少必要身份的 fake 事件，新增可分阶段释放主子事件的合成 fixture；验证旧代码可复现“主开场白＋子正文、子完成后连接关闭而主最终正文未读”，且合法 fixture 不依赖省略身份才能通过。

## 2. Root Event Ownership

- [x] 2.1 在 `CodexOfficeBackend._send_app_server_message` 绑定真实主 thread、主 turn 和当前连接实例，建立按事件类别判定归属的边界；验证匹配、其他 thread、同 thread 旧 turn、缺失/冲突身份与未知扩展通知的分类测试通过，启动时排队的通知同样受检。
- [x] 2.2 将正文、思考、工具生命周期与运行错误接入归属检查，保留主线程自身发出的子代理活动元信息，拒绝把子正文投影为主回答；验证主子交错及跨线程相同 item ID 的测试只产生主运行内容，明确外来错误不改变主结果，无法确认的受支持输出事件明确报协议异常。
- [x] 2.3 将带 `id + method` 的原生请求与通知独立分派，保留主问答/审批的原 request ID；非主或无法确认归属的请求显式拒绝/报不支持，动态工具继续遵守既有宿主能力边界；验证请求获得一次对应响应、不静默挂起、不冒用授权，也不产生错误的主问题卡。

## 3. Terminal Outcomes and Cleanup

- [x] 3.1 仅在主 thread 与主 turn 匹配后处理 `turn/completed`，子/旧轮终态不得退出读取或触发连接及待答任务清理；验证分阶段 fixture 在子完成后连接仍开放、无主 done、主问题仍可答，释放主最终正文及终态后才正常收口。
- [x] 3.2 显式返回 `success`、`stopReason`、`error` 与原生绑定，区分 completed、failed、interrupted、用户停止、EOF、未知/缺失状态；验证参数化测试覆盖各结果，部分主正文与 thread ID 保留，异常均不默认为 `end_turn` 或自动重发 prompt。
- [x] 3.3 保留首个不可恢复主错误，区分 `willRetry=true` 的原生恢复，并维持所属连接清理、活动记录比较释放及环境未知退出保护；验证“不可恢复错误后 completed”仍失败、“原生重试后 completed”可成功，取消/异常只清理所属运行且仅产生一次可见终态。

## 4. Text Reconciliation, Usage and Diagnostics

- [x] 4.1 将 `streamed_agent_items` 改为主 item 的片段、累计长度和完成状态，以完成全文核对已投影内容；验证仅全文、相等全文、当前边界的严格前缀补齐及重复完成场景输出恰好一次，commentary 与 final 顺序保持。
- [x] 4.2 跟踪可追加内容边界，对全文冲突、完成后冲突文本和跨正文/工具边界的迟到后缀明确失败；验证相关乱序/冲突 fixture 保留已显示正文，不跨 item 搜索去重、不重复追加全文、不把迟到后缀挪到后续内容之后。
- [x] 4.3 将 token 用量限定到主线程，协议提供 turn 时进一步核对；保留 `contextId`、`baselineRequired` 与累计差值口径；验证主子用量交错、同线程旧轮和下一轮续接的账本测试不覆盖、不重复累加，不自行汇总子线程 total。
- [x] 4.4 增加按类别限量或汇总的归属拒绝/协议异常诊断，仅包含方法、原因、计数、必要标识摘要及长度；验证大量外来事件不会无限增加日志或用户错误，使用正文/思考/工具参数/凭据哨兵断言新增诊断不泄露内容。

## 5. Integration and Delivery

- [x] 5.1 使用初始化前已设置临时用户数据根的 Bridge 集成测试，验证完整主回答、部分正文加错误及中断的实际持久化和界面事件；断言子完成不触发主完成，最终记录不含子正文、失败不被 done 覆盖且历史记录不改写；若现有错误消费确实缺失，仅作必要修正并用隔离界面 fixture 验证。
- [x] 5.2 回归主运行问答、审批、`turn/steer` 和 stop 与子通知交错的控制路径；验证 `tests/test_codex_user_interactions.py` 等相关用例保持单 stdout reader、原请求响应关联、停止后的旧答案拒绝及所属连接清理，不新增子代理交互授权。
- [x] 5.3 对普通本机、node 和既有 SSH 的 fake transport 参数化验证共同归属逻辑，并运行相关 Codex/环境/Bridge/用量回归（`test_codex_remote.py`、`test_codex_office.py`、`test_codex_environment.py`、`test_session_switch_streaming.py`、`test_workbench_stream.py`、`test_token_usage_bridge.py`）；验证旧 exec 与其他 Backend 路由未改变，记录实际通过、失败或未覆盖范围，不把 mock SSH 当作真实远端验收。
- [x] 5.4 更新 `AGENTS.md` 及相关原生交互开发文档，说明主运行身份、真实终态、补齐限制与核验版本；验证文档与实现一致、`openspec validate fix-codex-root-turn-event-isolation --strict` 通过，交付说明明确执行端更新才生效、未生成的历史正文不可恢复，本任务不发布安装或重跑生产线程。
