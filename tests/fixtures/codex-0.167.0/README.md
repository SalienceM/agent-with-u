# Codex event identity evidence

`event-identity-schema.json` 提取自本机 `codex-cli 0.167.0` 的
`codex app-server generate-json-schema --experimental --out <isolated-dir>`。
生成使用临时 `CODEX_HOME`，没有启动模型或续接线程。

每项保留原文件相对路径、SHA-256、required 和 properties；另外保存本次需要的
Turn、状态及主线程子代理活动条目定义。这是字段证据摘录，不是可独立解析全部
`$ref` 的完整 schema。未保存无关协议和任何用户消息。

正文、思考、item 生命周期、运行错误均有 threadId/turnId；完成通知使用
threadId + turn.id。0.167.0 用量通知也要求 turnId，适配器对含 turnId 的通知
必须核验，并按设计保留仅线程累计通知的兼容分支，不声称该分支来自本版本。
交互请求使用真实 JSON-RPC id，params 内另有 threadId/turnId。
与既有 0.166.0 问答 fixture 对比，threadId/turnId/itemId 字段未变；本目录不声称
已核验 0.166.0 的全部通知。

主线程 collabAgentToolCall / subAgentActivity 可投影工具生命周期元信息；
agentsStates 中的子回答、prompt 等不能拼入主回答。
