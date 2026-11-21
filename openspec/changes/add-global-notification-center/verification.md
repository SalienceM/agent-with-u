# Verification

## Scope

2026-11-21 完成 `add-global-notification-center` 实现验收。顶栏通知统一接入合并、Kit、原生交互和执行确认，保留原节点及原请求返回；修复日志采用黑底绿字、独立滚动跟随，并持久记录每次修复耗时。

## Results

| 检查 | 结果 |
| --- | --- |
| `python scripts/test_merge_workflow_isolated.py` | 42 项通过；最终输出 `.qa/notification-merge-final.log` |
| `python -m unittest tests.test_notifications tests.test_notification_bridge tests.test_user_interactions tests.test_session_collaboration_store` | 27 项通过；通知查询优化后两个通知模块另行复核，14 项通过 |
| Playwright `notifications.spec.ts` | 11 项通过；扩展主窗口 360px 点击检查后，该项定向复核通过 |
| Playwright `project-merges.spec.ts` | 35 项通过 |
| Playwright `user-interactions.spec.ts` | 5 项通过 |
| `npx tsc --noEmit` | 通过 |
| `openspec validate add-global-notification-center --strict` | 通过 |
| `git -c core.safecrlf=false diff --check` | 通过 |

通知与合并浏览器回归使用独立 Vite 端口 `55197`，通过 `AWU_ENGINE_TEST_PORT` 指定。没有停止或复用其他预览服务。

## Behavior

- 真实页面 reload 后恢复相同操作和已读修订；已读不回答问题、不批准计划、不清除真实待办。
- 合并窗口关闭后可从通知返回；原生问题、旧执行确认和 Kit 运行分别核对准确 ID。目标缺失、离线或无权限时不替换目标。
- 通知打开 Kit 不领取客户端步骤，普通查看不调用修复启动、合并准备或应用。原有确认仍独立。
- 100 个进度事件不会制造额外提醒；密集日志不重复 Git 检查。跨节点请求并发上限为 2，账户切换和迟到响应保持隔离。
- 日志首次打开默认跟随；上翻暂停，可回到最新。裁剪保留可用阅读锚点，隐藏后释放订阅。
- 修复计时使用实际执行边界，重复请求不重置；完成冻结，离线保留最后已显示值，未知退出和旧记录不伪造时长。历史尝试分页回看，迟到旧回调不污染当前尝试。
- 主窗口空页、聊天、LOOP 和工程视图保留统一入口。360px 测试按正常交互收起侧栏抽屉后打开通知，确认无横向溢出。

## Visual Checks

已检查以下隔离浏览器截图：

- `.qa/engine-browser/notification-center-360.png`
- `.qa/engine-browser/notification-app-360.png`
- `.qa/engine-browser/notification-repair-desktop.png`
- `.qa/engine-browser/notification-log-360-light.png`

窄屏通知、桌面修复日志以及浅色壁纸下的日志均可读；日志使用不透明黑底和绿色正文，暂停跟随后的返回按钮可用。

## Limits

后端使用临时数据库、临时仓库和 fake Backend；浏览器使用隔离样例及模拟 API，并阻断生产连接。主窗口测试保留真实 `App` 导航与顶栏，仅用无执行能力的替身替换昂贵的 Session 内容。刷新验收是实际浏览器 reload，但不代表生产节点或模型验收。

未执行安装包构建、部署或发布，也未自动提交、合并或归档本变更。完整 LOOP、文件传输及发布子系统接入不在此方案范围；Kit 内已有发布回执随原运行入口呈现。
