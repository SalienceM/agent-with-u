# AgentWithU 维护入口 · Java 架构走查

AWU 2.2　/　工程设计 V2　/　2026-12-12　/　工作台已接入开发版

[操作指南](quickstart.md) · [AWU 2.2 实施计划](../../openspec/changes/add-java-review-workbench/implementation-plan.md) · [OpenSpec 实施清单](../../openspec/changes/add-java-review-workbench/tasks.md) · [真实修订试点](../../openspec/changes/add-java-review-workbench/pilot.md)

[离线阅读全套设计](index.html) · [在线交互原型](https://awu-path-review.swearingenbarbara19.chatgpt.site/) · [PR #128 走查证据](../../openspec/changes/add-java-review-workbench/examples/review-128.html)

**点左侧「扩展」下方的「走查」，打开独立的走查标签栏。** 首次进入默认关联当前会话，之后恢复上次打开的走查。点「Session 会话」切回聊天标签栏。也可以从 Git、项目分支或 AWU 合并请求进入。核对版本后点击「开始分析」。查看历史时读取执行端保存的报告。运行新代码需要配套的前端与 Python 执行端，以及执行节点上的 Git 和 JDK 17+。

当前开发版围绕两版快照提供两个视图。**Diff** 默认列出变更文件，点选文件对照原始代码。**处理流** 展开工程目录，只展示当前版本已解析的直接调用，走查人选择下一步。切换视图会保留所选文件、方法和路径。点顶部 **俺寻思** 可围绕当前行、差异和调用路径追问，同一份报告共用一条问答线程。

[校准、例外和测试证据](governance.md) · [容量、隔离和回退](operations.md) · [试点记录表](../../openspec/changes/add-java-review-workbench/review-sheet.md)

维护变更为 `add-java-review-workbench`。在线交互原型和离线设计页保留了目标设计，包含尚未交付的能力。实际进度与使用边界见操作指南及实施清单。

## 接手顺序

| 要找什么 | 入口 | 重点 |
| --- | --- | --- |
| 产品体验 | [架构、特征与逻辑走查](../../openspec/changes/add-java-review-workbench/architecture-review.md) | 同图切换基线、Diff 与变更后。保留未变路径，按层级展开 |
| 工程边界 | [提案](../../openspec/changes/add-java-review-workbench/proposal.md) · [技术设计](../../openspec/changes/add-java-review-workbench/design.md) | Java 解析、语义校准、版本治理、规则与后端适配 |
| 实施与验收 | [任务清单](../../openspec/changes/add-java-review-workbench/tasks.md) · [验收矩阵](../../openspec/changes/add-java-review-workbench/acceptance.md) | 先跑通无模型走查。首轮关注 A01–A08 和 B01–B10 |
| 数据与复现 | [样例说明](../../openspec/changes/add-java-review-workbench/proof/README.md) · [静态产物契约](../../openspec/changes/add-java-review-workbench/contracts/artifact.schema.json) · [特征契约](../../openspec/changes/add-java-review-workbench/contracts/feature-bundle.schema.json) | 每个判断都应回到对应版本的方法、行号和证据 |

## 设计资料与当前界面的区别

1. 各入口使用同一份报告。目录按两版已保存路径合并，调用只在单个版本内查找。旧执行端未提供完整清单时标明范围，不读取当前工作区补齐历史目录。
2. 原型中的全图、校准、批注、规则试算和模型归纳不在当前走查界面提供。原设计和历史数据保留，人工验收以当前操作指南为准。
3. 固定源版本、提取配置、基线、特征清单和规则版本。刷新产生候选，保留旧结论供回放。模型关闭或切换后端不改变静态证据。
4. 先核对本地版本中的工作区、差异入口、前后端通信、任务与模型适配接口。Java 是首期被分析的语言，提案未要求改造 AWU 的宿主技术栈。实现时保留同一目录中已有的开发进度。

## 两组回归样例

- **#128 航班查询**　三个入口中查询和导出受影响，定时同步未变。原来的 DAO 写方法仍在，变化在于两个上游入口开始可达它。核对 `CacheAside.java` 第 11 行和 `CacheDao.java` 第 9 行。
- **#207 批处理**　八组共 128 个入口，两处方法修改影响 32 个入口。调用关系不变，旧侧锁被移除，新侧出现并行流，显式循环最大层数从 2 升到 5。

## 本地复核

在项目根目录用 PowerShell 运行以下命令。仅阅读设计无须安装工具。复跑需要 OpenSpec CLI、JDK 17 或 21、Python 3.10+。最后的契约检查还需要 jsonschema 4.x。若 Python 启动器名为 `py`，可将 `python` 换成 `py -3`。

```powershell
openspec validate add-java-review-workbench --strict --no-interactive
Push-Location .\openspec\changes\add-java-review-workbench\proof
try {
    python -B -X utf8 verify.py
    python -B -X utf8 trace_features.py
    python -B -X utf8 project_features.py
    python -B -X utf8 check_contracts.py
} finally {
    Pop-Location
}
```

OpenSpec 为实施依据。离线页面是本次设计快照，后续进度请以变更目录内的文件为准。
