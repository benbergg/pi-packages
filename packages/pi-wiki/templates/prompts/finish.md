请为当前活跃任务（目标参数：{{TASK_DESC}}，支持直接传 `taskId` 或 `workspace/active/<taskId>` 路径；留空则默认当前会话绑定或本仓唯一活跃任务）执行 Karpathy 式 Wiki 结项编译沉淀流程：

1. 调用 `wiki_task_close_preview({{TASK_ARG}})` 扫描本次任务的设计、计划、调研与验证文档，同时对照既有正式 Wiki 条目与 **`impactMap` 多页级联影响图谱**（受影响仓 `_overview.md`、关联 `domains/` 域页、共享 `entities` 跨仓条目、依赖本仓的上下游仓概览及反链邻域页，以及潜在冲突条目；注意：活跃任务结项务必传 `taskId`，切勿传 `sourcePath` / `readonlySource: true`，那是 `/wiki ingest` 只读吸收外部资料专用的）；
2. 严格按「3 个月复利尺 + 非代码尺」过滤与路由：
   - **必沉淀**：
     - **系统地图变化与顺手纠偏**：新增/变更契约或本次读源码顺手发现既有 `_overview.md` / 条目存在事实漂移 → 级联 `merge` 顺手修正；
     - **最终生效的跨仓/业务真相与状态流转**：跨 ≥2 仓时必须归入具体粗粒度业务域 `domain:<业务域>`（**禁止落入 `domain:shared` 垃圾桶域**），并把**前端按钮文案、业务俗称、常见问法**（如「生成回评」「回评至平台」「卡在生成中」）写入 `aliases` 提高业务词召回；
     - **关键取舍 Why（ADR）与脱敏后的隐性踩坑/排障根因**（去工单号与租户/订单/人名/时间线）；
     - **跨项目通用的查库/分库定位/日志取证配方**：若本次沉淀出跨仓可复用的基础设施或取证经验（如分库路由兜底查询、通用日志查询模板），单独分流沉淀到 `global/howto/`（不要埋在单仓或单次工单里）；
   - **坚决 `skip`**：一次性编码步骤清单、被推翻的中间草稿、逐行代码复述、一次性测试造数/抓包流水账、带日期的时间点评测明细与单次工单现场（仅留在归档快照中）；
   - **中途取消任务**：若需求放弃或设计有硬伤，可直接 `cancel: true` + `cancelReason: "<原因>"` 封存（无需沉淀时也可用 0-Token 命令 `/wiki cancel`）；若“为何否决该方案”具备长期复利教训，可在 `cancel: true` 的同时附带 1 条 `create`（Rejected `decision`）/ `merge`（避坑约束）原子落盘并双向溯源；
3. 向我展示简洁的四动作确认清单（每项标明 `merge` / `create` / `supersede` / `skip`、目标路径/章节、精炼结论摘要及并发 `expectedMtimeMs`）；
4. {{INTERACTION}} **等待我明确确认最终清单后**，再调用 `wiki_task_close_apply({ taskId, actions | cancel, cancelReason? })` 执行原子级联沉淀并将任务目录封存至 `workspace/archive/YYYY-MM/`（正文中引用的 `![[evidence/...]]` 附件会自动复制到目标 `<scopeDir>/assets/` 并重写引用；即使所有文档均为 `skip`，也必须调用 `wiki_task_close_apply` 完成归档移出 `workspace/active/`）。
