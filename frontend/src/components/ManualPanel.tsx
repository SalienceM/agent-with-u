import React, { useEffect, useMemo, useState } from 'react';
import { MarkdownBody } from './MarkdownBody';
import scheduledPromptsGuide from '../../../docs/session-scheduled-prompts.md?raw';
import scheduledPromptsRelease from '../../../docs/session-scheduled-prompts-release.md?raw';

interface ManualPanelProps { onClose: () => void; }

interface ManualItem {
  title: string;
  icon: string;
  summary: string;
  entry: string;
  tips?: string;
  keywords?: string;
  document?: string;
  steps?: { title: string; text: string; command?: string }[];
}

interface ManualSection { id: string; title: string; icon: string; intro: string; items: ManualItem[]; }

const SECTIONS: ManualSection[] = [
  {
    id: 'session-schedules', title: 'Session 定时任务', icon: '◷', intro: '到点在已有普通 Session 执行预设指令；计划由所属执行节点调度。',
    items: [
      { icon: '◷', title: '配置定时指令', summary: '支持单次、每日、每周和固定间隔。忙时排队，原聊天提供实时输出；默认合并补跑一次，可选跳过。',
        entry: '输入框工具栏 → 定时指令', tips: '保存为停用不执行。执行节点需保持运行，暂停、失败及结果未知不会被到点触发解除；队列暂停时面板会给出恢复入口。',
        keywords: '定时计划 调度 scheduled prompts 时区 弱网 离线', document: scheduledPromptsGuide },
      { icon: '↶', title: '发布说明与兼容限制', summary: '升级保留普通会话；直接降级旧版本可能重放定时队列，需要先停用计划、核对退出并处理失败项。',
        entry: '本页 → 展开完整文档', keywords: '迁移 回滚 降级 安装包 tzdata 已知限制', document: scheduledPromptsRelease },
    ],
  },
  {
    id: 'workspace-collaboration', title: '跨节点工作区协作', icon: '🌐', intro: '直接在普通对话中协调自己的节点、Session 和文件。',
    items: [{ icon: '🌐', title: '让聊天操作 AWU', summary: '可以询问可见节点，按名称查找 Session、搜索文件、分段读取文本，再按模板生成文件并落到目标节点。重名时返回候选，不会猜测；查询不会执行写操作。',
      entry: '普通对话；Session → 绑定能力 → Prompts → 跨节点工作区协作',
      tips: '默认启用并按需调用，不预载节点历史。控制窗口和目标节点均需保持连接并升级到支持版本。仅支持 Session 工作区内 UTF-8 文本，每批最多 100 个文件、1 MiB；不处理旧 SSH Session、二进制文档或凭据文件。',
      steps: [
        { title: '发现', text: '例如：帮我看看现在能访问哪些节点，再找 work_1 中的需求文件 A。' },
        { title: '组合', text: '例如：参考 home 节点「项目规范」Session 中的 template.md，把 A 每个需求拆成一个文件，在 home 新建一个 Session 存放全部结果。' },
        { title: '确认', text: '当前节点、当前 Session 的普通写入遵循输入工具栏「跳过确认」，无需额外的跨工作区确认。跨 Session／跨节点写入及新建 Session 则单独展示实际目标、Backend 和文件清单；确认一次只允许这一批新增，不覆盖、不删源文件、不自动执行新会话。「跳过后续」不扩展到其他 Session 或节点。' },
        { title: '回执', text: '成功后返回文件校验记录和可点击 Session 链接。断线不代表停止已提交写入；用原 requestId 查询或重试，不要新建重复任务。' },
      ] }],
  },
  {
    id: 'start', title: '快速开始', icon: '🚀', intro: '从创建会话到发出第一条任务。',
    items: [
      { icon: '＋', title: '新建会话', summary: '选择普通对话或 Loop 会话、模型后端、执行节点和工作目录。目录选择器支持直接新建、重命名文件夹，本机与远端操作一致。', entry: '左侧栏顶部「＋」', tips: '工作目录决定模型可以直接查看和修改哪个项目。' },
      { icon: '💬', title: '普通对话', summary: '适合问答、编程、分析、修改文件和运行命令。回复支持逐字流式显示、思考块与工具执行过程。', entry: '新建会话 → 普通会话' },
      { icon: '↑', title: '回看输入历史', summary: '输入框首行按 ↑ 回看最近 10 条输入；↓ 向后翻，Escape 返回原草稿。刷新、关闭应用再打开仍可恢复，只填入、不自动发送。', entry: '当前 Session 输入框 ↑ / ↓', tips: '历史保存在当前客户端，按用户、节点和 Session 隔离；只保留文字，不恢复附件或 Kit 代确认。旧会话会从已加载的用户消息补回缺失历史。删除 Session 会清理本机对应历史；清除浏览器／应用本地数据后不保证恢复未进入聊天记录的输入。' },
      { icon: '▦', title: '多面板工作区', summary: '支持 1×1、1×2、2×2 布局，同时查看多个独立会话。蓝色边框表示当前焦点面板。', entry: '输入框上方「1×1 / 1×2 / 2×2」', tips: '截图、粘贴图片和全局动作都会投递到最后聚焦的面板。' },
      { icon: '📂', title: '工作目录', summary: '会话绑定一个项目目录，模型的读写、命令、Git 和技能操作均以它为基础。顶栏只显示末级目录名，点击即可复制完整路径。', entry: '新建会话 / 顶栏 📁 标签' },
      { icon: '⏹', title: '中止回答', summary: '模型运行时发送按钮会变为停止按钮，可立即终止当前生成或工具执行。', entry: '输入框右侧停止按钮' },
    ],
  },
  {
    id: 'chat', title: '对话与输入', icon: '✦', intro: '文字、图片、语音和内容渲染能力。',
    items: [
      { icon: '⌨', title: '文字与引用', summary: '输入任务，使用 @ 引用项目文件或整个目录；支持多行编辑、历史上下文和斜杠命令。', entry: '底部输入框', tips: '@ 选择器中点击名称或 Enter 引用文件/目录，点击「进入」或 Tab/→ 浏览下一层，← 返回上级；「引用当前目录」或 Ctrl/⌘+Enter 选择当前层（含根目录、空目录）。也可直接输入 @src/ 定位，目录路径保留尾斜杠，含空格的路径自动转义。选择只填入，不发送、不读取目录内文件正文。关闭选择器后，空闲时 Enter 发送；模型回答期间继续输入会自动排队；Shift+Enter 换行。' },
      { icon: '🖼', title: '图片粘贴', summary: '支持 Snipaste、系统剪贴板和本地图片。图片会先显示为附件缩略图，再随消息发送给支持视觉的模型。', entry: 'Ctrl+V 或输入框图片按钮' },
      { icon: '🔎', title: '图片预览与缩放', summary: '点击待发送缩略图、消息附件或正文图片，以整个窗口居中预览，首次自动完整显示长图和横图。滚轮／触控板／双指可连续缩放，放大后拖动查看细节。', entry: '点击聊天中的图片', tips: '「适应」恢复完整居中，「1:1」查看原始尺寸；双击在两者间切换。键盘 + / − 缩放，方向键移动，0 适应窗口，1 原始尺寸，Esc 关闭；缩放仅作用于图片，不改变聊天字号。' },
      { icon: '✂', title: '区域截图', summary: '调用系统选区工具，选择完成后自动把截图加入当前输入框附件。', entry: '输入框截图按钮 / 可配置全局快捷键' },
      { icon: '🎙', title: '语音转文字', summary: '支持 OpenAI 兼容接口、DashScope 与本地 faster-whisper，将语音转成输入文字。', entry: '输入框麦克风；设置 → Voice-to-Text' },
      { icon: '◉', title: '实时语音对话（实验）', summary: 'Fun-ASR 实时识别停顿后自动发送给当前 Session Backend；模型流式生成时分块合成 Edge TTS 并立即顺序播放，支持开口打断。', entry: '输入框工具栏「◉ 实时语音对话」', tips: '先在设置中把 STT 设为 DashScope 并配置 API Key；停顿时长、收音阈值和打断开关位于 Assistant Voice。' },
      { icon: '🔊', title: '回答朗读', summary: '使用 Edge 神经语音朗读已经完成的助手回答。只提取正文，自动清理 Markdown、链接并略过代码块；不会读取思考过程或工具日志。', entry: '悬停助手消息 → 🔊；设置 → Assistant Voice', tips: '默认不会自动播放；朗读生成发生在会话所属执行节点，因此本机、Web 和 Relay 会话的操作方式一致。' },
      { icon: '@', title: '引用 Codex 会话', summary: '输入 @CODEXSESSION:，按标题、工作目录或 ID 查找当前执行节点上的原生 Codex 会话。', entry: '输入框 → @ → Codex 会话', tips: '点击候选或按 Enter、Tab 填入完整 ID。发送时会附上标题、目录及近期可见问答。本节点无可用 Codex 或没有匹配会话时，候选为空。' },
      { icon: '▣', title: 'Markdown 与代码', summary: '回复支持标题、列表、表格、引用、代码高亮、链接和图片。工具调用可折叠查看输入与输出。', entry: '消息气泡；设置 → Render Markdown' },
      { icon: '◫', title: '试用开发版', summary: '首次选择可信的 AWU 源码目录，点「切到开发版」。当前窗口刷新后沿用原账号、会话和聊天草稿。', entry: '右上角「更多功能」→ 试用开发版', tips: '点顶部「开发版 · 切回正式版」即可返回。开发版能修改真实会话和文件。切换只更新主窗口界面，后端和桌面程序保持不变。' },
      { icon: '✧', title: '试用新版', summary: '查看最近一次 Java 走查，或打开离线示例。桌面主窗口中还可以切换到「试用开发版」。', entry: '输入框「更多」→ 试用新版，或点助手回复中的试用按钮', tips: '试用走查只读。点左侧「扩展」下方的「走查」打开完整报告，选中行号或调用路径后点顶部「俺寻思」提问。离线页面只为可信文件启用脚本。' },
      { icon: '◈', title: 'Codex 内联可视化', summary: 'Codex 的 visualize 插件生成 HTML 视图时，聊天里直接显示可切换场景的卡片，不再暴露原始调用 JSON。', entry: '模型调用 visualize 时自动出现', tips: '只读取执行节点 ~/.codex/visualizations 下的 HTML（≤4 MB）；脚本在沙箱 iframe 中运行，不能联网、读取存储或访问聊天页面。视图可收起、展开高度或重载。' },
      { icon: 'A±', title: '对话字号', summary: '全局调整消息字号，可用滑块或输入工具栏上的 A− / A+ 快速步进。输入工具栏默认只显示图标，含义可悬浮查看。', entry: '设置 → Font Size / 输入框工具栏' },
      { icon: '↥', title: '自动续写', summary: '模型因长度限制停止时，可自动发送继续指令，从上次位置接着输出。', entry: '输入工具栏 / /autocontinue' },
    ],
  },
  {
    id: 'flow', title: '效率工作流', icon: '⚡', intro: '不打断主线的任务组织与辅助空间。',
    items: [
      { icon: '🧬', title: '序列任务', summary: '任务和调度状态都保存在执行端，默认逐条执行。回答期间继续输入会排队；关闭控制端、切换会话或 Relay 断线不影响执行端连跑。控制端可暂停、继续、编辑、排序或清空待发任务。', entry: '回答期间继续使用底部输入框，队列条可暂停／继续', tips: '暂停只阻止后续任务；■ 停止同时暂停序列。失败会保留条目，可核对结果后「重试并继续」。执行端重启自动恢复待发队列，但结果未确认的执行中条目会暂停，防止重复副作用。支持 /compact、/clear、/new、/autocontinue、/continue 与 Skill 命令；其他 UI 命令会明确报错，不会当提示词发给模型。' },
      { icon: '💭', title: 'By the way 旁路问答', summary: '基于最近对话摘要开启独立问答，不污染主会话上下文，也不会打断正在执行的任务。', entry: '会话中的悬浮 💬 按钮', tips: '回答可一键加入序列任务或发送回主对话。' },
      { icon: '📌', title: '便签本', summary: '本地草稿与待办空间，支持可勾选清单、标题、搜索、置顶、颜色、归档、文本和图片，不进入模型会话。', entry: '顶栏 📌 / Ctrl+Shift+N' },
      { icon: '🗂', title: '素材池', summary: '集中保存粘贴或生成的图片与文件，支持预览、固定、取消固定和删除，可跨后续步骤引用。', entry: '顶栏 🗂' },
      { icon: '✨', title: 'Prompts 提示词', summary: '把常用指令保存成可复用模板，在不同会话快速插入。', entry: '扩展 → Skills 与 Prompts → Prompts 页签' },
      { icon: '🧩', title: 'Skills 仓库父级管理', summary: '能力库的 Skills / Prompts 分页使用完整窗口宽度，支持搜索。仓库与独立 Skill 统一为紧凑列表：点击仓库名称展开子项，行尾「···」展开改名、默认档、维护手册和运行准备等操作。同仓库自动归为 Parent（只有一个子项也一样）；无仓库来源的本地 Skill 保持独立。搜索命中子项仍保留完整父组，不改变整组操作范围。', entry: '扩展 → Skills 与 Prompts；Session → 绑定能力', keywords: 'Parent 父级 仓库 分组 OpenSpec 全选 单独 启用 关联',
        tips: '绑定能力勾选父级，一次启用当前全部子项；展开可关闭某个子项，或用「仅此项」只保留本组的某一个，其他仓库不受影响。旧会话的部分绑定会显示实际数量，不自动全开。之后新安装的子项需再次选择，避免悄悄扩大执行权限。「整组设为默认」作用于当前子项和以后新建的 Session，不修改旧会话。父级改名不改子 Skill 名称、slash 命令或源文件，名称和手册保存在当前执行节点。父级引用请在俺寻思输入 @SKILL 并从菜单选择，显示名称旁携带稳定引用，无需记 ID；将汇总所有已安装子项资料和父级总手册。' },
      { icon: '📦', title: '按仓库批量安装 Skill', summary: '先在市场顶部「安装到」选择节点，再选择仓库并点击「安装此仓库全部」。新打开市场优先使用当前 Session 节点，可独立修改，不改变全局默认连接。搜索只过滤显示，不会缩小批次范围。批次确认后目标锁定，关闭弹框不取消任务；需取消未提交批次或完成结果查看后才能换节点。网页版的直连节点是服务器，不是浏览器所在电脑。', entry: '扩展 → 扩展市场 → 安装到 → 安装此仓库全部', keywords: '节点 本机 远端 仓库 全装 批量 安装 市场 布局 运行准备 弹窗',
        tips: '核对完整清单、来源、执行节点与文件目录后提交；每批最多 500 项。默认跳过当前版本，保留同名冲突和本地修改；需要替换时单独勾选覆盖。仓库内重名条目需逐个选择。执行端逐项导入并汇总成功、跳过、失败，失败可单独重试；回执未知时重查原批次，不重复提交。关闭批次窗口不停止任务，同一市场页可用「查看安装批次」继续查看；刷新页面或重启执行端不保证保留回执。安装只导入文件，不运行 Skill、不自动启用，不再逐项弹出运行准备。需要时点击「查看运行准备」；已就绪无需重复准备，实际依赖下载仍需核对计划后确认。' },
      { icon: '📖', title: 'Skill 使用手册与 @SKILL 答疑', summary: '能力库每行的「手册 ↗」打开独立阅读窗口；「··· → 维护手册」编辑人类使用说明。维护内容与原始 README / SKILL.md 分开保存，更新或重新安装 Skill 不会覆盖你的手册。', entry: '扩展 → Skills 与 Prompts → 手册 ↗；俺寻思输入 @SKILL', keywords: '使用文档 手册 维护 原始资料 窗口 弹窗 预览',
        tips: '在俺寻思输入 @SKILL 选择父级（默认）或展开子项后提问，Skill 是当前 Session／项目的附加参考资料，不会替换注意力焦点或另开问答线程。引用仅本条有效：发送成功后清除，下次不主动引用就不会自动追加或重读手册；发送失败保留草稿供重试。删除草稿中的引用或点击「清除 Skill 参考」立即移除本条资料，历史问答不受影响。引用不要求启用 Skill，也不会安装或执行。最多引用 3 个父级/子项，展开后最多 100 份资料，合计最多 36K 字符、单份最多 12K；各子项公平分配正文预算并标注截断，过大的组会提示缩小范围。父级总手册补充整体流程，不替代子项资料。可同时粘贴截图答疑（最多 8 张、合计 16 MiB、单张 2000 万像素），模型需支持图片，仍禁用工具。显式引用时答疑会结合会话摘要、当前界面、执行节点的有限项目资料（工作目录浅层清单及 README、项目清单、OpenSpec 配置片段）和实际绑定命令，不会扫描整仓库或执行 CLI。文档中的 CLI 命令不等于聊天 slash 已接入。未固定时切换 Session 会清空草稿和图片，固定时仍留在原项目，但不会把已发送的引用沿用到下一条。旧手册问答归回所属 Session。原始文档可切换渲染/源码，安全预览不会执行脚本或加载外部资源。多窗口保存冲突保留草稿并提示核对。浏览器需允许本站弹窗；桌面创建失败会显示原因并保留原面板。' },
      { icon: '/', title: 'Skill 命令与 OpenSpec 工作流', summary: '市场安装后，在 Session 的「绑定能力」启用。聊天输入 / 会列出本会话的 Skill；通用格式为 /skill 技能名 参数。选择命令只填入输入框，确认参数后发送，结果仍显示在当前聊天。', entry: '右键 Session → 绑定能力 → Skills；当前聊天输入 /', keywords: 'openspec opsx slash 斜杠 命令 缺少 CLI 项目 初始化',
        tips: '仅菜单打开时读取绑定元数据，无市场下载或定时扫描。忙碌/队列未结束时，Skill 命令保留在草稿中，不自动入队。当前支持本执行节点上的 Codex、Qwen Code、Claude Agent；纯 API 与 SSH 线程不宣称有通用文件/终端通道。原生 TUI 命令不能直接当作 SDK 命令。',
        steps: [
          { title: '1. 安装与启用是两步', text: '在目标执行节点的市场安装业务工作流 Skill，再绑定到这个 Session。SKILL_NOT_INSTALLED 表示此节点未安装；SKILL_NOT_ENABLED 表示已安装但会话未启用。不会自动安装或绑定。' },
          { title: '2. 项目初始化与维护入口', text: '当前 Session 的执行节点安装了 OpenSpec 工作流 Skill 后，主聊天输入 /opsx- 才会出现这一组项目入口；未安装不显示，卸载后刷新或重开菜单即移除。项目准备入口无需绑定，具体工作流仍需在 Session 启用。CLI 仍需自行安装。/opsx-init 初始化当前 Session 项目；/opsx-update 更新已有适配文件，不升级 CLI；/opsx-list 列出变更；/opsx-status <change-id> 查看工件状态；/opsx-show <id> 查看详情；/opsx-validate [id|--all|--specs|--changes] 校验文档（默认全部）；/opsx-help [子命令] 与 /opsx-version 查询实际帮助和版本。选择只填草稿，再发送才由 Agent 执行。' },
          { title: '初始化的边界', text: '/opsx-init 默认使用 --tools none，由 AWU 继续管理已绑定 Skill，不重复生成 Agent 适配文件。已初始化请勿重复 init；有残留目录或父项目时先检查，不自动覆盖。发送时检查当前节点的 Backend PATH / 项目 node_modules/.bin，缺少 CLI 报 OPENSPEC_CLI_MISSING，不自动下载；其他工作流缺少 openspec/config.yaml 时提示使用 /opsx-init。Agent 必须核验实际版本、help 支持和项目根，结果回到当前聊天。俺寻思能解释这些入口，但不执行或自动转发；应用 /init、/status 含义不变。' },
          { title: '3. 显式选择工作流', text: '例如 /opsx-apply market-persistent-cache 等价于 /skill openspec-apply-change market-persistent-cache。new、continue、ff、apply、verify、sync、archive 等快捷入口只在对应 Skill 已安装且绑定时出现；其他 Skill 始终可用通用 /skill 入口。命令参数按任务文本传递，不直接拼成 shell。' },
          { title: '4. 查看结果与处理错误', text: '调用沿用本 Session 的节点、项目、工具权限和聊天流。缺少工具或准备期间发生解绑/Skill 更新会报错，不会静默运行旧选择。应用 /new、/clear 不会被 Skill 覆盖；安装一个 Skill 不代表授权发布或 Kit 代确认。' },
        ] },
    ],
  },
  {
    id: 'loop', title: 'Loop 深度任务', icon: '🔁', intro: '让模型多轮执行、评审和优化同一个完整目标。',
    items: [
      { icon: '🔁', title: '普通 Session 转 LOOP', summary: '保留原会话的聊天记录、Backend、工作目录和原生 Agent 上下文，制定全局目标后直接进入 Execute；转换完成后由你手动开始第一轮。', entry: '侧栏右键普通 Session → 转为 LOOP', tips: '运行中的会话需先等待当前回答结束。' },
      { icon: '💡', title: 'Idea 构想阶段', summary: '并行扩展多个想法，支持文字和图片。封存后综合成全局目标，原始诉求仍保留可追溯。', entry: '新建 Loop 会话 → Idea' },
      { icon: '▶', title: 'Execute 迭代', summary: '每轮都是对完整目标的一次最佳尝试，依次进行 Prepare、Execute、Analysis；步骤可串行或并行。', entry: 'Loop 面板 → 开始本轮' },
      { icon: '✋', title: '人工接管与交还', summary: 'LOOP 空闲、断点已处理且旧调用已退出时，可接管；loopout 可开启人工轮。确认后状态条持续显示快照、记录整理和提交阶段。人工对话与操作保留为 Manual LOOP，空人工轮交还时不占记录。', entry: 'LOOP 面板 / 流程 → 人工接管；人工聊天顶栏 Manual LOOP → 交还 LOOP', tips: '接管会关闭 Auto；交还只切回面板，不自动运行。运行中不能强制接管。超时或断线请检查状态，不要盲目重发；已切换但界面加载失败时只重试加载。旧执行端仅支持基本状态核对。' },
      { icon: '◎', title: '独立评审', summary: '可用不同模型独立评分执行结果，降低执行者自评过高的问题；得分、风险和趋势决定是否继续。', entry: 'Loop → 策略与心智' },
      { icon: '⚙', title: '策略与心智', summary: '设置交付分、输出分、最大轮数、风险阈值、执行/评审模型和强制遵循的策略。支持预设。', entry: 'Loop 面板 → ⚙ 策略与心智' },
      { icon: '📎', title: 'Addon 执行中补充', summary: '运行期间追加文字或图片要求，不影响当前轮，从下一轮 Prepare 开始吸收；已应用内容保留历史。', entry: 'Loop Execute 阶段 → Addon' },
      { icon: '🧭', title: '意图守卫', summary: '首轮计划后独立检查方向是否偏离原始意图；中高风险时给出非阻塞提醒和改写建议。', entry: 'Loop 首轮自动运行' },
      { icon: '⏯', title: '断点恢复与自动继续', summary: '每个子阶段和步骤都会持久化；中断后从未完成位置继续。自动模式会按策略连续启动下一轮。', entry: 'Loop 操作区' },
      { icon: '🗑', title: '停止并删除本轮', summary: '放弃误触或错误迭代，恢复代理上下文；Git 项目可选择同时恢复本轮前的工作区快照。', entry: 'Loop Execute 操作区', tips: '恢复文件会撤销该轮产生的修改，请确认后使用。' },
      { icon: '🏁', title: 'Loop Out 与新一轮', summary: '满足输出条件或达到风险/轮数限制后汇总成果。Loop Out 不是终点，可修改目标后开始新一轮。', entry: 'Loop Out 面板' },
      { icon: '🔀', title: '面板 / 流程视图', summary: '在详细面板和流程图之间切换，查看每轮 Prepare、步骤执行、Analysis 的状态与耗时。', entry: 'Loop 顶栏视图切换' },
    ],
  },
  {
    id: 'project', title: '项目与版本', icon: '📦', intro: '查看文件、比较改动并完成 Git 工作流。',
    items: [
      { icon: '🌳', title: '工作目录树', summary: '浏览项目文件和目录，查看已暂存/未暂存计数，打开文本文件预览或编辑。', entry: '左侧栏「文件」视图', tips: '目录按需展开，刷新只读取根和当前展开层，保留原列表，不读取文件正文。Git 状态独立更新，慢 Git 不阻止继续展开和刷新目录；文件树不计算逐文件增删行数。外部程序改动后可手动刷新，不会定时扫描整个项目。远端会话已绑定的本地副本仍会读取本地元数据，比对哈希仅在点击「比对」时执行。' },
      { icon: '👁', title: '文件预览与编辑', summary: '点击文件查看内容；手机弹窗填满可用区域，右上角可直接关闭。窄栏的「工具」展开次要操作，点击文件名查看完整名称与来源。Markdown 可导出独立 HTML；PDF、DOCX 与 Draw.io 使用离线渲染器，Excel/PPT 使用结构化预览；文本和代码可编辑保存。', entry: '文件行的预览图标 / 点击文件名', tips: 'Excel 可按住鼠标左键双向拖动，手机直接滑动；轻点选格，「查找 / 缩放」展开搜索与统计，「内容」展开并复制已加载的长值/公式。标签可横滑；预览不计算公式、不修改原文件。Word/PDF 默认适配宽度，可手动放大；Word 默认选字，切换「手形浏览」后可拖动。DOCX 失败自动回退兼容预览。Draw.io 保留 Sheet、滚轮缩放、左键拖动及两种渲染模式。独立文件窗口固定原文件来源，关闭原预览、换 Session 或切换 Chat/Engine 不影响阅读；源页面关闭后，只要原来源仍可访问就能重新读取。离线保留已加载内容与草稿，重新连接只核对来源，不自动重载或重试保存；刷新页面则需重新读取，不是离线正文缓存。换账号或身份域会遮蔽旧内容。未确认的保存只核对原请求；窗口不会抢占 Session 控制权。旧版窗口请重新打开；退出整个应用若停止 sidecar，独立窗口不保证继续在线。' },
      { icon: '🌐', title: 'HTML 页面与交互预览', summary: 'HTML/HTM 默认显示浏览器渲染页面，可切换源码。CSS、图片、字体和关联页面按原执行节点的工作目录读取；「实际位置」可点击定位，不会改用控制端同名文件。', entry: '文件 → HTML 文件 → 页面 / 源码', tips: '可信页面可点击「启用页面脚本」使用按钮、模块 JS 和本地 fetch 交互；源码切换保留当前页面状态。只读静态预览不等于运行服务：外部 CDN、登录、后端 API、动态计算的模块路径、XHR 和服务端路由需要真实服务地址。不会自动启动服务、提交表单或轮询刷新目录。', keywords: 'html htm 浏览器 渲染 交互 实际位置 JavaScript CSS 相对路径' },
      { icon: '±', title: 'Diff 变更对比', summary: '查看文件相对版本库的新增、删除和修改，辅助确认提交范围。', entry: '提交变更面板 → 点击文件名' },
      { icon: '＋', title: '加入版本追踪', summary: '将未跟踪文件执行 Git add，支持逐项操作和分组全选。', entry: '提交变更 → 未跟踪文件' },
      { icon: '✅', title: '提交与推送', summary: '选择要提交的文件，填写或让 AI 生成提交说明；提交推送会等待推送真正完成后再返回主界面。', entry: '左侧栏「提交」' },
      { icon: '📥', title: 'Stash 暂存工作区', summary: '临时收起尚未提交的修改，让工作区恢复干净；之后需要 Apply/Pop 拉回才能继续提交。', entry: 'Git 操作区', tips: 'Stash 不是提交，也不会自动进入其他分支。' },
      { icon: '⇄', title: '本机 / 远端双向同步', summary: '文件树合并展示两端内容：💻 本机独有可上传，☁ 远端独有可下载；比对后显示一致、不同或冲突。每个远程 session 独立保存本机目录，建好后也能随时更换。', entry: '左侧「文件」视图 → 本机目录「指定 / 更换 / 比对」' },
    ],
  },
  {
    id: 'models', title: '模型与连接', icon: '🌐', intro: '选择模型、代理方式和任务实际运行的机器。',
    items: [
      { icon: '🤖', title: 'Backend 与运行参数', summary: 'Backend 负责账号、连接、CLI 和默认值；管理器顶部可选择任一已加入且在线的执行节点，配置、MCP 与登录终端都会严格作用于该节点。共享节点仅本机或 Relay 主用户可修改。', entry: '设置 → Backend Manager → 管理执行节点' },
      { icon: '🧲', title: '接管已有 Codex 会话', summary: '从当前所选 AgentWithU 执行节点读取原生 Codex threads，导入可见历史并继续同一上下文。家里执行节点通过 Relay 连接时，不需要家庭公网 IP 或 SSH。', entry: '新建会话 → 选择执行节点 → Codex → 接管已有', tips: '执行节点应以拥有这些 Codex 会话的同一系统用户运行，并已安装独立 Codex CLI。' },
      { icon: '🔀', title: 'Loop 分角色模型', summary: '任务执行、想法、目标、评审和旁路可分别覆盖模型与档位。例如执行用 Terra / medium，评审用 Sol / max；每次结果会记录实际选型。', entry: 'Loop → 策略与心智 → 角色运行配置' },
      { icon: '🛡', title: '权限确认', summary: '控制模型执行写文件和命令时是否逐次确认。跳过确认更流畅，但会按当前进程权限直接执行。', entry: '输入工具栏 ⚡（悬浮查看说明）' },
      { icon: '🧭', title: '代理与网络', summary: '为 Codex/Qwen 等 CLI 配置系统代理或自定义 HTTP 代理，不要求系统全局代理或 TUN。', entry: 'Backend Manager → 环境/代理配置' },
      { icon: '📡', title: '连接池与执行节点', summary: '同一界面可连接本机、当前 Web Backend 或多个远端执行节点；新建会话时选择归属节点，之后任务固定在该节点执行。', entry: '顶栏 📡 → 可分配执行节点' },
      { icon: '🔗', title: 'Relay 中继', summary: '执行节点主动连接中继，客户端经令牌找到它，无需把执行机直接暴露到公网。桌面、Linux 和 Docker Web Backend 都可成为执行节点。', entry: '顶栏 📡 → 当前物理执行端 / 中继连接' },
      {
        icon: '＋', title: '新执行节点接入 Relay',
        summary: '授权用新执行机器的 deviceId，不是 Session ID、用户 ID 或节点显示名。以下命令是操作示例，不会自动执行。',
        entry: '新节点：连接 → 本机能力 / 当前 Web 节点；Relay 服务器：终端',
        keywords: '节点ID 节点 ID device-id grant users.json 注册 授权 被拒绝 device is not assigned',
        steps: [
          { title: '1 · 在新节点读取 ID', text: 'Web 版在连接面板 A 卡片显示节点 ID。Windows 桌面版启动一次后，在新机器的 PowerShell 读取下面文件；显式配置 AGENT_WITH_U_DEVICE_ID 时以配置值为准。Linux 默认读取 ~/.agent-with-u/device-id；Backend 设置了 AGENT_WITH_U_DATA_ROOT 时，文件位于该数据目录。', command: 'Get-Content "$HOME\\.agent-with-u\\device-id"' },
          { title: '2 · 在 Relay 服务器授权', text: '用 Relay 正在使用的同一份 users.json。把示例路径、用户名和节点 ID 替换为实际值。源码部署在项目目录和对应 Python 环境执行；独立包将 python -m src.relay_server 换成 ./agent-with-u-relay。Docker 在 Relay 容器内执行，官方 Compose 用户文件为 /data/users.json。', command: 'python -m src.relay_server --users-file "/实际路径/users.json" user list\npython -m src.relay_server --users-file "/实际路径/users.json" user grant "Relay用户名" "新节点ID"' },
          { title: '3 · 在新节点发布', text: '连接面板 A 选择「纳管执行节点」，填写 Relay 地址、主 Token 和显示名，保存并连接。桌面版按提示重启，Web Backend 即时生效。主 Token 仅用于节点注册；控制端使用用户 Token 登录。不要把 Token 或密码粘进聊天、截图或文档。' },
          { title: '4 · 确认在线', text: '出现 device is not assigned to a Relay user 时，核对授权 ID 和用户文件。授权后节点会自动重连，无需重启 Relay；成功日志为 device online。控制端刷新设备列表，将新节点加入可分配节点。' },
          { title: '可选 · 设置设备主用户', text: '首次被授权的用户默认成为设备主用户。仅在需要改选管理者时执行，不是每次接入的必需步骤。', command: 'python -m src.relay_server --users-file "/实际路径/users.json" user set-default "Relay用户名" "新节点ID"' },
        ],
      },
      { icon: '🖥', title: '当前节点执行与发布', summary: '控制连接始终保留；本节点可分别设置是否承接 Agent 会话、是否发布到 Relay。设为控制端专用后仍能管理 Backend、Session 和更新，但不会出现在新建会话的执行节点候选中。', entry: '顶栏 📡 → 本机能力 / 当前 Web 节点' },
    ],
  },
  {
    id: 'desktop', title: '桌面与个性化', icon: '🖥', intro: '低干扰桌面操作与外观设置。',
    items: [
      { icon: '〰', title: 'Smooth 顺滑问答', summary: '后台监控约定手势，静默截取全屏或预设区域并自动发送到最后聚焦会话。模型忙时自动排队。', entry: '设置 → Smooth 顺滑问答', tips: 'Ctrl+双击左/右键截图；不会记录普通输入。' },
      { icon: '◫', title: '幽灵窗口', summary: '在预设截图区域中央显示当前会话的半透明卡片，实时查看问题、回答和生成状态；鼠标停在面板内可用滚轮浏览会话历史，始终不抢焦点。', entry: 'Smooth 开启后 → 左 Shift + 双击左键', tips: '再次触发隐藏；滚轮只在面板范围内滚动历史，不影响当前输入焦点。' },
      { icon: '🎨', title: '主题与背景', summary: '切换界面主题、设置背景图、背景透明度和面板透明度。', entry: '设置 → Theme / Background / Transparency' },
      { icon: '📋', title: '日志查看器', summary: '实时查看后端运行日志，排查模型启动、网络、代理、技能和工具执行问题。', entry: '顶栏 📋' },
      { icon: '⬆', title: '数据导入导出', summary: '备份或迁移后端配置、Prompts 与 Skills。会话历史和本机技能凭据不会混入导出包。', entry: '设置 → Data Management' },
    ],
  },
  {
    id: 'commands', title: '快捷键与命令', icon: '⌘', intro: '无需翻找按钮的快速入口。',
    items: [
      { icon: '/', title: '/help', summary: '显示当前支持的斜杠命令。', entry: '输入框输入 /help' },
      { icon: '🧹', title: '/clear', summary: '清空当前会话显示和历史上下文。', entry: '输入框输入 /clear' },
      { icon: '🗜', title: '/compact', summary: 'Codex 和 Claude 请求原生压缩，兼容 API 折叠发送历史，Qwen 和 DeepSeek Harness 由运行时自动压缩。聊天记录保留。', entry: '输入框输入 /compact' },
      { icon: '💰', title: '/cost 与 /status', summary: '查看 token/费用估算以及当前会话、模型与连接状态。', entry: '输入框输入 /cost 或 /status' },
      { icon: '▶', title: '/continue', summary: '要求模型从上次停止的位置继续。', entry: '输入框输入 /continue' },
      { icon: '∞', title: '/autocontinue', summary: '开启或关闭达到输出上限后的自动续写。', entry: '输入框输入 /autocontinue' },
      { icon: '⚙', title: '/model 与 /config', summary: '查看当前模型信息和后端配置摘要。', entry: '输入框输入 /model 或 /config' },
      { icon: '📝', title: '/init', summary: '在项目中生成 AGENTS.md，引导模型理解项目规则和工作方式。', entry: '输入框输入 /init' },
      { icon: '📌', title: 'Ctrl+Shift+N', summary: '打开或关闭便签本。', entry: '桌面全局快捷键' },
      { icon: '✂', title: '截图快捷键', summary: '后台唤起系统区域截图，快捷键可修改或禁用。', entry: '设置 → Screenshot Hotkey' },
    ],
  },
];

export const ManualPanel: React.FC<ManualPanelProps> = ({ onClose }) => {
  const [active, setActive] = useState(SECTIONS[0].id);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SECTIONS.filter((section) => section.id === active);
    return SECTIONS.map((section) => ({
      ...section,
      items: section.items.filter((item) =>
        `${item.title} ${item.summary} ${item.entry} ${item.tips || ''} ${item.keywords || ''} ${(item.steps || []).map(step => `${step.title} ${step.text} ${step.command || ''}`).join(' ')}`.toLowerCase().includes(q)),
    })).filter((section) => section.items.length > 0);
  }, [active, query]);

  const count = SECTIONS.reduce((sum, section) => sum + section.items.length, 0);
  return (
    <div style={overlayStyle} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <style>{`
        @media (max-width: 700px) {
          .manual-panel-body { flex-direction: column; }
          .manual-panel-nav { width: auto !important; display: flex; overflow-x: auto; overflow-y: hidden !important; border-right: 0 !important; border-bottom: 1px solid var(--theme-border); }
          .manual-panel-nav button { min-width: max-content; margin: 0 4px 0 0 !important; }
          .manual-panel-content { padding: 14px 12px 28px !important; }
          .manual-panel-grid { grid-template-columns: minmax(0, 1fr) !important; }
        }
      `}</style>
      <div style={panelStyle}>
        <header style={headerStyle}>
          <div>
            <div style={{ fontSize: 19, fontWeight: 800, color: 'var(--theme-text)' }}>📖 AgentWithU 使用手册</div>
            <div style={{ marginTop: 3, fontSize: 11, color: 'var(--theme-text-muted)' }}>{count} 项功能 · 点击分类浏览，输入关键词快速查找</div>
          </div>
          <button onClick={onClose} style={closeStyle} title="关闭 (Esc)">×</button>
        </header>
        <div style={searchWrapStyle}>
          <span style={{ opacity: .55 }}>⌕</span>
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索功能、入口、快捷键……" style={searchStyle} />
          {query && <button onClick={() => setQuery('')} style={clearStyle}>清除</button>}
        </div>
        <div className="manual-panel-body" style={bodyStyle}>
          <nav className="manual-panel-nav" style={navStyle}>
            {SECTIONS.map((section) => (
              <button key={section.id} onClick={() => { setActive(section.id); setQuery(''); }} style={{
                ...navButtonStyle,
                ...(active === section.id && !query ? activeNavStyle : {}),
              }}>
                <span>{section.icon}</span><span>{section.title}</span><small style={{ marginLeft: 'auto', opacity: .55 }}>{section.items.length}</small>
              </button>
            ))}
          </nav>
          <main className="manual-panel-content" style={contentStyle}>
            {filtered.length === 0 ? (
              <div style={emptyStyle}>没有找到“{query}”相关功能</div>
            ) : filtered.map((section) => (
              <section key={section.id} style={{ marginBottom: 26 }}>
                <div style={{ marginBottom: 12 }}>
                  <h3 style={{ margin: 0, fontSize: 17, color: 'var(--theme-text)' }}>{section.icon} {section.title}</h3>
                  <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--theme-text-muted)' }}>{section.intro}</p>
                </div>
                <div className="manual-panel-grid" style={gridStyle}>
                  {section.items.map((item) => (
                    <article key={`${section.id}-${item.title}`} style={cardStyle}>
                      <div style={iconStyle}>{item.icon}</div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 750, color: 'var(--theme-text)' }}>{item.title}</div>
                        <div style={{ marginTop: 5, fontSize: 12, lineHeight: 1.65, color: 'var(--theme-text-muted)' }}>{item.summary}</div>
                        <div style={entryStyle}><b>入口</b><span>{item.entry}</span></div>
                        {item.tips && <div style={tipStyle}>💡 {item.tips}</div>}
                        {item.document && <details style={{ marginTop: 10, fontSize: 12 }}>
                          <summary style={{ cursor: 'pointer', color: 'var(--theme-accent)' }}>展开完整文档</summary>
                          <MarkdownBody text={item.document} style={{ lineHeight: 1.7, overflowWrap: 'anywhere', overflowX: 'auto' }} />
                        </details>}
                        {item.steps && <details style={{ marginTop: 10, fontSize: 12 }}>
                          <summary style={{ cursor: 'pointer', color: 'var(--theme-accent)' }}>展开操作步骤与命令</summary>
                          {item.steps.map(step => <div key={step.title} style={{ marginTop: 12, lineHeight: 1.65 }}>
                            <strong>{step.title}</strong>
                            <div style={{ color: 'var(--theme-text-muted)' }}>{step.text}</div>
                            {step.command && <pre style={{ margin: '6px 0', padding: 8, overflowX: 'auto', background: 'var(--theme-input-bg)', borderRadius: 'var(--ui-radius-sm, 2px)', userSelect: 'text' }}><code>{step.command}</code></pre>}
                          </div>)}
                        </details>}
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            ))}
          </main>
        </div>
      </div>
    </div>
  );
};

const overlayStyle: React.CSSProperties = { position: 'fixed', inset: 0, zIndex: 3400, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 18, background: 'rgba(0,0,0,.64)', backdropFilter: 'blur(8px)' };
const panelStyle: React.CSSProperties = { width: 'min(1120px, 96vw)', height: 'min(820px, 92vh)', display: 'flex', flexDirection: 'column', overflow: 'hidden', borderRadius: 'var(--ui-radius-lg, 3px)', border: '1px solid var(--theme-border)', background: 'var(--theme-panel-bg, var(--theme-bg))', boxShadow: '0 30px 90px rgba(0,0,0,.48)' };
const headerStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '17px 20px 13px', borderBottom: '1px solid var(--theme-border)' };
const closeStyle: React.CSSProperties = { width: 34, height: 34, borderRadius: 'var(--ui-radius-sm, 2px)', border: '1px solid var(--theme-border)', background: 'rgba(255,255,255,.04)', color: 'var(--theme-text)', fontSize: 23, cursor: 'pointer' };
const searchWrapStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, margin: '12px 16px', padding: '9px 12px', border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-lg, 3px)', background: 'var(--theme-input-bg)' };
const searchStyle: React.CSSProperties = { flex: 1, minWidth: 0, border: 0, outline: 0, background: 'transparent', color: 'var(--theme-text)', fontSize: 13 };
const clearStyle: React.CSSProperties = { border: 0, background: 'transparent', color: 'var(--theme-accent)', cursor: 'pointer', fontSize: 11 };
const bodyStyle: React.CSSProperties = { flex: 1, minHeight: 0, display: 'flex', borderTop: '1px solid var(--theme-border)' };
const navStyle: React.CSSProperties = { width: 184, flexShrink: 0, overflowY: 'auto', padding: 10, borderRight: '1px solid var(--theme-border)', background: 'rgba(255,255,255,.018)' };
const navButtonStyle: React.CSSProperties = { width: '100%', display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, padding: '9px 10px', border: '1px solid transparent', borderRadius: 'var(--ui-radius-sm, 2px)', background: 'transparent', color: 'var(--theme-text-muted)', cursor: 'pointer', textAlign: 'left', fontSize: 12 };
const activeNavStyle: React.CSSProperties = { color: 'var(--theme-accent)', borderColor: 'var(--theme-accent)', background: 'var(--theme-accent-bg)', fontWeight: 700 };
const contentStyle: React.CSSProperties = { flex: 1, minWidth: 0, overflowY: 'auto', padding: '18px 20px 34px' };
const gridStyle: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))', gap: 10 };
const cardStyle: React.CSSProperties = { display: 'grid', gridTemplateColumns: '38px 1fr', gap: 10, padding: 13, border: '1px solid var(--theme-border)', borderRadius: 'var(--ui-radius-lg, 3px)', background: 'rgba(255,255,255,.025)' };
const iconStyle: React.CSSProperties = { width: 36, height: 36, display: 'grid', placeItems: 'center', borderRadius: 'var(--ui-radius-lg, 3px)', background: 'var(--theme-accent-bg)', color: 'var(--theme-accent)', fontSize: 17, fontWeight: 800 };
const entryStyle: React.CSSProperties = { display: 'flex', gap: 7, alignItems: 'baseline', marginTop: 8, paddingTop: 7, borderTop: '1px dashed var(--theme-border)', fontSize: 11, color: 'var(--theme-text-muted)' };
const tipStyle: React.CSSProperties = { marginTop: 7, padding: '6px 8px', borderRadius: 'var(--ui-radius-sm, 2px)', background: 'rgba(234,179,8,.08)', color: 'var(--theme-text-muted)', fontSize: 11, lineHeight: 1.5 };
const emptyStyle: React.CSSProperties = { height: '100%', display: 'grid', placeItems: 'center', color: 'var(--theme-text-muted)', fontSize: 13 };
