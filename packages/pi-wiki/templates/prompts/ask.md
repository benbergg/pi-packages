请围绕问题「{{QUERY}}」执行 Karpathy 式 **Query → Synthesis → File-Back（先查活 Wiki → 带引用综合 → 按需复利回写）** 流程：

### 1. 先查 Wiki（不从零盲扫代码）
1. 先调用 `wiki_search`（结合关键词、`entity`、`codePath`、`module`）并按需用 `wiki_list` 或读 `_index.md` 定位相关页面；若正式库未命中，可补传 `includeRaw: true` / `includeActiveTasks: true` 二级兜底检索尚未吸收的 `raw/` 资料或活跃任务文档（并用 `wiki_get` 直接读取）；
2. 对命中页面调用 `wiki_get({ path, section?, follow: true })` 顺着出链、反链与 `depends_on` 展开上下文；若命中 `[已废弃]` 条目，顺着 `supersededBy` 读取替代页面；
3. 仅当 Wiki 存在明显缺口、疑似代码漂移、或需要核对细节时，再定向读取对应本地源码佐证（切勿忽视已有 Wiki 结论）。

### 2. 输出带溯源引用的高信噪比综合回答
- 根据问题形态选择最清晰的表达方式：结论摘要、跨仓对比表、端到端调用链路/Mermaid 图、或根因清单；
- 每条关键事实明确附带 Wiki 相对路径引用（如 `[[domains/...]]` / `[[repos/...]]`）或源码文件路径；
- 若核对源码时发现既有 Wiki 与最新代码不一致，明确标出差异点。

### 3. 主动提出 File-Back（复利回写）提案
如果本次回答产出了**有 3 个月以上复利价值的新综合结论**（例如跨仓对比分析、新发现的隐性链路/约束、已核实的文档纠偏），在回答末尾附上 1–3 行精简回写提案：
- **建议动作**：`wiki_update(section: ..., logAction: "query-fileback")`（局部纠偏/补充）或 `wiki_save(logAction: "query-fileback")`（沉淀新对比/分析页，注明目标 `scope`、`type` 与 `sources`）；
- **等待我确认后再落盘**，切勿未经确认擅自修改正式 Wiki。
