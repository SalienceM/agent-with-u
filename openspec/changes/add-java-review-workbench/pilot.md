# Spring PetClinic · 两个公开工程、四组真实修订对照

[多模块执行端和交互测量](#多模块试点) · [验收矩阵](acceptance.md) · [人工复核记录](review-sheet.md)

试点取自公开工程 [spring-projects/spring-petclinic](https://github.com/spring-projects/spring-petclinic) 的本地浅克隆。四个提交的 `pom.xml` 都指向 Git 对象 `db5b9f78a5370deae4ace1192d5a8acf4b140d8e`，声明 Java 17、Spring Boot 4.1.0、Spring Data JPA。仅从本地提交读取版本，不检出、不构建、不执行被审工程或其测试。以下生产代码行号相对 `src/main/java/org/springframework/samples/petclinic/owner/`。

## 先读差异得到的核对清单

### A · 修改共享的宠物关联逻辑

| 版本 | 完整提交 |
| --- | --- |
| L | `88e37c15cf6fc8490b01bc3e8e2c800cec1ac272` |
| H | `676db04515ee5f289641cea6cb379dc02b40f67f` |

`Owner.addPet(Pet)` 由多个入口复用。旧版 `Owner.java` L97–101 只在 `pet.isNew()` 时加入集合。新版 L97–110 对空参数、已在集合中、两个已持久化对象的 ID 相同三种情形提前返回。L104 新增循环，L109 接纳通过前述检查的对象。需要验证持久化宠物补关联和重复添加两类场景。

`PetController.java` 两侧未变，L48 声明公共路由前缀 `/owners/{ownerId}`。按代码中的显式调用，预期以下三个入口可达受影响方法。入口可达性无法证明本次请求实际经过这些分支。

| 方法与相对路由 | 两侧代码证据 |
| --- | --- |
| GET `/pets/new` | L100–103，`initCreationForm` 直接调用 `addPet` |
| POST `/pets/new` | L107–125，`processCreationForm` 未因校验失败提前返回时调用 `addPet` |
| POST `/pets/{petId}/edit` | L144–168，`processUpdateForm` 调用 `updatePetDetails`。L186–197 仅在未找到现有宠物时调用 `addPet` |

对照入口 GET `/pets/{petId}/edit` 的 `initUpdateForm`（L139–142）只返回视图。另一个生产变更是 `PetValidator.validate`，新版 `PetValidator.java` L36、L39–48 增加长度上限 30。两个 POST 参数带 `@Valid`，L94–97 的 `initPetBinder` 注册校验器。这是需单列的框架回调，不能画成 POST 直接调用 `validate`。另有两份测试文件变更。

### B · 查询入口新增参数清洗

| 版本 | 完整提交 |
| --- | --- |
| L | `0f6e8614047bd74cf6223b4d8a858d2ed2824f8a` |
| H | `bb37aad8c332264723817d855e8b3b96b7c392bc` |

预期只影响 GET `/owners`。两侧 `OwnerController.java` L94–100 的 `processFindForm` 均将空引用转为空字符串。旧版直接使用非空姓氏，新版 L102–104 增加 `else`，对非空姓氏调用 `strip()`。分页查询从 L104 移到 L107，`findPaginatedForOwnersLastName` 从 L130 移到 L133，内部仓储调用从 L133 移到 L136。项目内部调用目标应保持一致。无结果、唯一结果和多结果三个出口应保留。GET `/owners/find`（L89）只打开查询表单，不应被归为同一变更入口。另一份变更位于 `OwnerControllerTests.java`。

## 本机提取与预先标注清单的对照

2026-12-12 使用 JDK 17.0.10 在本地交替执行 A、B 各三轮，两个提交对各自的入口数量、变化集合和调用链一致。每个版本共识别 17 个 HTTP 入口。统计范围包含 `src/test` 下的 Java 源码。方法和调用点总数不能解释为生产系统受影响的入口数。

| 组别 | Java 文件 | 已解析方法 | 项目内调用点 | 有编译缺口的文件 | 编译诊断数 | 入口结果 |
| --- | --- | --- | --- | --- | --- | --- |
| A | 49 → 50 | 187 → 190 | 296 → 316 | 44 → 45 | 1184 → 1195 | 3 变化，14 未知 |
| B | 49 → 49 | 185 → 187 | 294 → 296 | 44 → 44 | 1158 → 1184 | 1 变化，16 未知 |

- **A 的三个入口与预期一致。** 修改前后都能定位上述三个调用点。新版 `Owner.addPet` 的方法范围从 L97–101 延至 L97–110，新增一层显式循环。两个 POST 的框架校验回调仍缺少关联证据。单独看这三个入口会漏查 `PetValidator.validate` 中的长度判断，仍须查看该文件差异。
- **B 的单个变化入口与预期一致。** `processFindForm` 的方法体摘要发生变化，`findPaginatedForOwnersLastName` 的方法体摘要保持一致。两侧四个已解析的项目内调用目标依次为 `getLastName`、`findPaginatedForOwnersLastName`、`getId`、`addPaginationModel`。JDK 的 `String.strip()` 不在项目内方法索引中，具体行为需对照新版 L103 的原文。
- **入口外的变化单列复查。** 正式比较器在两侧分别计算入口可达集合。A 有 4 个变更方法在两侧均未关联已识别入口，包含 `PetValidator.validate`。B 有 2 个。报告在「文件与批注」里单列这些方法，不能把“未关联”解释为“无人调用”。
- **未测范围。** 四份源码清单均无冻结缺口。分析器没有加载 Spring、JPA、校验库或测试库，诊断包含无法解析的包和类型。比较器对其余入口采取保守判断，未将未知计作未变。未运行真实容器、数据库或测试，不能从仓储方法名推断提交结果。两组预期由助手先读差异形成，尚待维护者人工复核，不能据此宣称生产准确率。

## 局部重跑与全量结果核对

每次先做一次全量分析，再分别以 A 的 `Owner.addPet`、B 的 `OwnerController.processFindForm` 为重跑起点，重新冻结同一对提交。执行端校验工具、JDK、源码与提取事实的指纹后，两侧都能复用原始事实。因为两组都有解析缺口，每次都重新核对 17 个入口，沿用旧入口结论 0 个。**六次重跑的完整比较结果均与当次全量一致**，包括方法、分支、调用点、特征证据、入口与未知项。此实验没有改变提交，未验证中途编辑源码时的跨版本复用。

Windows 64 位，Python 3.10.11。每轮使用独立 Python 进程，未清理操作系统文件缓存。下表各项耗时为三次实测的中位数及范围，单位为毫秒。

| 组别 | 首次冻结 | 全量含冻结、两次 JDK 提取与比较 | 重跑含重新冻结及校验 | 单特征投影 |
| --- | ---: | ---: | ---: | ---: |
| A | 863（831–1,090） | 3,826（3,784–5,580） | 1,100（863–1,370） | 0.68（0.68–1.37） |
| B | 845（832–1,310） | 3,806（3,792–6,173） | 996（858–1,154） | 0.80（0.64–0.87） |

单特征投影从内存中的两侧事实计算 17 个入口及选中方法的命中，未配置自定义模块。A 的目标方法命中显式循环从 0 处增至 1 处。B 的目标方法两侧都命中 3 个条件节点，单看计数无法判断新增的 `strip()`。上述时间不含 Session、磁盘报告持久化、网络与前端布局。

用 Windows `K32GetProcessMemoryInfo` 获取峰值工作集。三次中 Python 进程的最大值为 A 40.0 MiB、B 39.2 MiB。每次提取在等待 Java 进程期间约每 50 毫秒读取一次累计峰值，所见最大值为 A 343.0 MiB、B 346.8 MiB，可能遗漏最后一次采样至进程退出间的增长。两个进程峰值时刻不同，未相加，也未计入 Git、桌面端和浏览器内存。

这两组仅检验同一工程的离线执行端，样本不足以评估 P95。另取下述微服务工程实测多模块开销。

## 多模块试点

公开工程 [spring-petclinic/spring-petclinic-microservices](https://github.com/spring-petclinic/spring-petclinic-microservices)，根 POM 为 `48895e752bc4cdb9b9054876d075d72a150a15b7`，8 个 Maven 模块、Java 17、Spring Boot 4.0.1。以下提交都取自本机 Git 对象。使用正式冻结、提取和 `java-review/4` 比较器。未检出或运行被审代码。

| 组别 | L → H | 从源码先读到的变化 | 实际输出 |
| --- | --- | --- | --- |
| C · PUT 的标识来源 | `1d76b00d683e86b62867a6bf59530f8ab301244f` → `e8b747ab522721076cacb5cf688eb8a54ba8c5c9` | customers 服务 `PetResource.java` L69–74，宠物 ID 从请求体移到路径参数，增加最小值约束。L73、74 仍调用 findPetById 和 save | 16 个入口方法均待核实。其中两个是同一路由的前后签名。工作台优先并列两个候选，分别展开对应侧的路径。未合并为一个确定变化的入口，也没有自动迁移批注 |
| D · 两个接口增加校验 | `dc9ca15a71189bc4be6c02518d7180232c0555b7` → `a3f9d06d36d7183b8e7a957d4d93d2dfc884f5ae` | `PetResource.java` L58、71 的创建和更新参数增加 @Valid。`PetRequest.java` L29 增加 @PastOrPresent | 2 变化，13 未知。两个入口方法体均未改，页面提示核对声明。DTO 字段变动单列在未映射文件，运行时校验结果待核实 |

每侧均有 64 份 Java 源码，其中 53 份存在编译缺口。C 方法 178 → 181，调用点 116 → 125，诊断 752 → 789。D 方法 176 → 178，调用点 116 → 116，诊断 735 → 751。入口按方法签名计数，同一路由的旧、新签名可以占两个位置。缺失框架绑定时，将待核实入口全视作无影响会漏掉 C。前端提供「关联改动待核实」筛选。两个工程的预期均待维护者独立确认。

### 执行端实测

2026-12-12 Windows 本机、JDK 17.0.10。C、D 交替各 10 次，每次新建独立 Python 进程，未清除操作系统缓存。下表用 20 个观测值的第 10、19 项计算最近秩 P50、P95。工作站同时有其他开发活动。采样仅涵盖当前代表输入。

| 阶段 | P50 毫秒 | P95 毫秒 |
| --- | ---: | ---: |
| 冻结两个提交 | 944.40 | 1,312.89 |
| 全量含冻结和两次 JDK 提取 | 4,125.76 | 5,111.22 |
| 指定 processUpdateForm 重跑，含重新冻结和事实验证 | 955.74 | 1,127.96 |
| 单次条件特征投影 | 0.50 | 1.05 |

每组 10 次报告各只有一个 SHA-256。20 次同输入重跑与各自全量报告逐项相等。两侧事实可以复用，缺依赖导致每次仍重新核对全部 16 或 15 个入口。结果不代表文件修改后的重算成本。最大工作集为 Python 39.1 MiB、基线 Java 260.5 MiB、待审 Java 261.1 MiB，按进程单独记录。Java 使用约 50 毫秒的采样间隔，可能遗漏最后一次采样后的增长。未计入客户端、Git 和网络成本。

### 界面实测

在 1280 × 880 的本机 Chromium 上加载 C、D 的真实报告。使用开发模式的正式组件和模拟传输，每项预热 2 次后测 20 次。计时从触发操作到第二个动画帧，再核对布局或展开结果。这个口径包含两帧等待，约 33 毫秒为本机常见的两帧时间。数据不含实际网络、SQLite 载入和页面冷启动，不能据此推算纯渲染耗时。

| 切换或展开 | C 的 P50 / P95 毫秒 | D 的 P50 / P95 毫秒 |
| --- | ---: | ---: |
| 左右布局 | 33.2 / 34.2 | 33.2 / 34.1 |
| 仅基线 | 33.4 / 34.1 | 33.1 / 33.8 |
| 恢复双版 | 33.6 / 41.6 | 33.2 / 33.9 |
| 叠加布局 | 33.2 / 33.9 | 33.0 / 33.9 |
| 功能清单 | 33.2 / 34.1 | 32.9 / 34.1 |
| 业务主线 | 33.2 / 34.2 | 33.5 / 34.2 |
| 展开主线证据 | 33.1 / 34.2 | 33.3 / 34.1 |

以下命令使用本机已有的 Git 克隆、前端依赖、Chromium 和 JDK。第一步更新 `.qa/java-review-v2-pilot/` 下两份测试报告并生成带时间标识的测量日志。第二步只在回环地址运行浏览器测试。默认报告不会上传。

```powershell
python -I -B -X utf8 scripts/java_review_pilot.py --repo .qa/java-review-v2-pilot/spring-petclinic-microservices --runs 10
if ($LASTEXITCODE) { throw 'Pilot failed' }
$env:AWU_JAVA_REVIEW_PILOT = (Resolve-Path .qa/java-review-v2-pilot).Path
Push-Location frontend
try {
    .\node_modules\.bin\playwright.cmd test -c playwright.engine.config.ts tests/engine/java-review.spec.ts -g B12 --output ../.qa/java-review-v2-pilot-ui
    if ($LASTEXITCODE) { throw 'UI check failed' }
} finally {
    Pop-Location
    Remove-Item Env:AWU_JAVA_REVIEW_PILOT
}
```

**验收边界**　公开工程实测补齐了 B12 的多模块执行时间、内存、同输入一致性和交互数据。尚缺独立标注的漏报和误报、业务成员交叉评审及实际部署环境验证，不能据此启用团队阻断。

## 复现 A、B 两组

在 AWU 仓库根目录用 Windows PowerShell 运行。要求本机 Git 克隆已有下列四个提交，Python 可导入 AWU 后端，PATH 提供 JDK 17。以下身份仅用于直接调用本地离线分析函数，不经过 Session 或 RPC。若目录不同只修改 `repo`。原始差异可用 `git -C <目录> diff --no-ext-diff --no-textconv <L> <H> -- src/main/java` 复核。

```powershell
$pilot = @'
import ctypes as c
import subprocess
import sys
from collections import Counter
from pathlib import Path
from threading import Event
from time import perf_counter
from unittest.mock import patch
from src.backend.engine_workbench import WorkspaceIdentity
from src.backend.java_review.freeze import freeze
from src.backend.java_review.analyzer import analyze
from src.backend.java_review.compare import compare
from src.backend.java_review.incremental import cached_facts
from src.backend.java_review.features import _project, DEFAULTS

def peak(handle):
    # Windows PROCESS_MEMORY_COUNTERS, 2 DWORDs + 8 SIZE_Ts.
    buf = c.create_string_buffer(8 + 8 * c.sizeof(c.c_size_t))
    if not c.windll.kernel32.K32GetProcessMemoryInfo(c.c_void_p(handle), buf, c.sizeof(buf)):
        raise c.WinError()
    return c.c_size_t.from_buffer(buf, 8).value / 2**20

class AnalyzerProcess(subprocess.Popen):
    maximum = 0
    def poll(self):
        state = super().poll()
        if state is None:
            type(self).maximum = max(type(self).maximum, peak(int(self._handle)))
        return state

repo = Path('.qa/java-review-v2-pilot/spring-petclinic').resolve()
scope = WorkspaceIdentity('local-pilot', 'pilot-executor', 'petclinic', str(repo), 'pilot-v1')
stop = Event()
cases = [
    ('88e37c15cf6fc8490b01bc3e8e2c800cec1ac272', '676db04515ee5f289641cea6cb379dc02b40f67f', {
        'GET /owners/{ownerId}/pets/new': ['initCreationForm', 'addPet'],
        'POST /owners/{ownerId}/pets/new': ['processCreationForm', 'addPet'],
        'POST /owners/{ownerId}/pets/{petId}/edit': ['processUpdateForm', 'updatePetDetails', 'addPet'],
    }),
    ('0f6e8614047bd74cf6223b4d8a858d2ed2824f8a', 'bb37aad8c332264723817d855e8b3b96b7c392bc', {
        'GET /owners': ['processFindForm'],
    }),
]
def run(lo, hi, expected):
    t0 = perf_counter()
    base, head = freeze(scope, lo, hi, stop)
    t1 = perf_counter()
    assert (base['commit'], head['commit']) == (lo, hi)
    for side in [base, head]:
        assert b'<java.version>17</java.version>' in side['files']['pom.xml']
        assert side['manifest']['pom.xml']['oid'] == 'db5b9f78a5370deae4ace1192d5a8acf4b140d8e'
        assert not side.get('gaps')
    with patch('subprocess.Popen', AnalyzerProcess):
        left, right = (analyze(s['files'], stop) for s in (base, head))
    report = compare(base, head, left, right, stop)
    t2 = perf_counter()
    assert len(report['unreachedMethods']) == (4 if hi.startswith('676db04') else 2)
    if hi.startswith('676db04'):
        assert any('PetValidator#validate(' in mid for mid in report['unreachedMethods'])
    entries = report['entries']
    actual = {e['label']: [mid.split('#')[1].split('(')[0] for mid in e['after']]
              for e in entries if e['status'] == 'changed'}
    assert len(entries) == 17 and actual == expected, actual
    print(hi[:7], Counter(e['status'] for e in entries), actual)
    for facts in [left, right]:
        print(facts['jdk'], len(facts['methods']), sum(len(m['calls']) for m in facts['methods']),
              len(facts['incompleteFiles']), facts['errors'])
    target = 'addPet' if hi.startswith('676db04') else 'processFindForm'
    method, = [m['id'] for m in right['methods'] if m['name'] == target and '/main/' in m['file']]
    stats = dict(method=method, sides=[])
    t3 = perf_counter()
    a, b = freeze(scope, lo, hi, stop)
    old, new = cached_facts(report['base'], a), cached_facts(report['head'], b)
    assert old and new
    stats['sides'] = ['base', 'head']
    again = compare(a, b, old, new, stop, previous=report, stats=stats)
    t4 = perf_counter()
    assert again == report
    assert (stats['reused'], stats['recalculated']) == (0, 17)
    print(stats)
    key = 'depth' if target == 'addPet' else 'cond'
    definition = next(d for d in DEFAULTS if d['id'] == key)
    t5 = perf_counter()
    detail = _project(report, dict(definition=definition, method=method), [])
    t6 = perf_counter()
    print('freeze/full/rerun/project ms:', [round(d * 1000, 2) for d in (t1-t0, t2-t0, t4-t3, t6-t5)])
    print('Python/Java peak MiB:', round(peak(-1), 1), round(AnalyzerProcess.maximum, 1))
    print('direct evidence:', detail['focus']['base']['local'], detail['focus']['head']['local'])

run(*cases[int(sys.argv[1])])
'@
foreach ($trial in 1..3) {
    foreach ($case in 0,1) {
        $pilot | python -B -X utf8 - $case
        if ($LASTEXITCODE -ne 0) { throw 'PetClinic check failed' }
    }
}
```
