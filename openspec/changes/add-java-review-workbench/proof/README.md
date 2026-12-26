# Java 源码提取与差异验证

这组代码的目的是让评审人亲手复核一个假设。只要把已有调用改道到一段会写库的逻辑，就可能让两个未改动的业务入口首次具备写入能力。

## 重跑

在本目录执行，需 Python 3.10 或更高版本与包含 jdk.compiler 的 JDK 17 或 21。校验脚本使用 assert，请使用常规 Python 模式。

```sh
python3 verify.py
python3 trace_features.py
python3 project_features.py
python3 render_report.py
```

`verify.py` 只使用 Python 标准库，分别调用 `java Probe.java fixtures/base` 和 head 对应命令。程序不运行目标业务代码，不连接数据库或模型。默认重建后与 examples 下的四份金标逐项比较。`--record` 是更新金标的维护选项，会覆盖这四份 JSON，普通验证不要传入该选项。`render_report.py` 根据已验证样例重建 `../examples/review-128.html`，可以离线展开调用点。此 HTML 仅演示查询改道证据，完整交互以第二版原型为准。

如果 Python 环境已安装 `jsonschema` 4.x，可再运行以下检查。

```sh
python3 check_contracts.py
```

此步骤除了 Schema 还检查引用完整性、R01 结果、R02 的直接依赖、R03 的无报告状态、摘要匹配、空引用及不存在引用的拒绝。结构与引用验证不能替代自然语言主张的语义审核。

## 怎样读结果

- `base.json` 与 `head.json` 为两个源树的静态事实。`nodes` 按限定签名索引。`calls` 有调用者、目标与文件证据。`entries` 与 `effects` 分别标记入口与 SQL 声明。`blobs` 使用 LF 规范化源码，`source` 是按文件名排序的内容摘要清单的 SHA-256。它并非 Git SHA。
- `delta.json` 中 `added`、`removed` 分别在 head、base 的 calls 内解引用。`impacts` 给每个受影响入口保留到每个效果方法的一条最短样例链。`before` 和 `after` 的调用 ID 在各自对应一侧解析。
- `finding.json` 给出 R01 的受限入口、资源和证据链。`overlay.json` 是人工示例映射。`review.json` 固定引用输入和状态。`assistant.json` 为手写的分级回答示范，未调用在线模型。
- `contracts/artifact.schema.json` 是可验证的样例子集契约。它固定为 demo 的具体提取器、边型和状态。正式实现需按 design.md 扩展解析可信度、未知项、动态绑定、调用点身份、工作区、审批与版本治理，再升级 schema 版本。

## 可复现范围

1. 样例只解析 demo 包的普通静态方法及其显式静态调用，以简化注解表示 GET、CRON 与两种固定 SQL。源码中的注解全部是本地定义。DAO 为占位方法，不能运行数据库集成测试。
2. 分析器用 JDK 编译器的符号和源码位置，设置 `-proc:none`。源文件以 Java 17 语法分析。验证环境为 OpenJDK 21。这里不测试真实 Spring 容器、自动注入、继承、动态代理、反射、运行时并发、事务或跨仓调用。
3. 边标识为调用者、被调用者与相同目标序号的摘要截断，仅适用于这组样例。未覆盖复杂重排及跨版本方法改名。条件逻辑由人根据给出的代码片段复核，程序没有构造完整控制流。
4. 验证程序以资源效果最短链的变化判断样例入口。生产应使用两侧变化种子与反向索引，独立比较方法体和所有关系，防止新增平行路径被更短的原路径遮住。不能将样例程序直接当成生产放行依据。
5. 所有演示结果仅适用于随附的固定数据。模型回答与评审意见仅为示范。

## 第二版的特征样例

- `trace_features.py` 调用 `FeatureProbe.java`。它从两版航班工程及临时生成的 8 组调度任务提取证据，逐项核对 `examples/features.json`。临时目录随验证结束删除。两侧各 128 个调度入口，共用 8 个处理方法。每个处理方法均读取任务和写审计。两个方法发生变化，32 个入口受影响。
- `project_features.py` 以 `catalog.json` 的 8 条内置条件和 1 条自定义回填条件重算 `feature-delta.json`。每个入口下的证据三元组为 [所属方法, 规范化值, 行号]。行号可变化。样例比较所属方法、值和出现次数，尚未对齐任意复杂语法和控制上下文。清单 ID 是样例文件内部键，浏览器导出使用本地标识。请按 kind、区间及目标核对。
- `check_contracts.py` 把文件 stem 当作键组合上述三份 JSON，按 `contracts/feature-bundle.schema.json` 校验，并复算投影与调用引用。`--record` 只用于 trace_features 和 project_features 的金标维护，正常复跑不使用。
- 样例只含静态可解析的显式调用。并发识别限于关联 Java 集合 API 的 parallelStream，锁识别限于 synchronized 语句块，循环取显式语句的最大词法深度，未建模并发调度及真实执行次数。演示项目中不含动态分派，故金标没有 UNKNOWN，正式实现需单独保留未知。
- features 中的短 hash 仅供页面显示。航班用原 source 的 7 位前缀，批任务用规范化文件数组序列化的摘要前缀。投影固定使用完整输入摘要。不要把这些示例值当作 Git 提交号。

