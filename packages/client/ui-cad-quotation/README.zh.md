---
description: "左侧栏 CAD 门制报价工作台：持久化报价项目、DXF/DWG 提取、DWG 预览、确定性报价工作流，以及标注 DXF 导出。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-cad-quotation

[English](README.md) | 中文

## Summary

增加一个全局左侧栏入口和一个整页 CAD 门制报价工作台。它在 Host 持久化报价项目，读取 DXF 与 DWG 图纸，把 DWG 预览为 SVG，将可见门标注或块提取结果变为带自动图纸标记的待确认门表，并按已确认门项计算人民币报价。带版本的确定性工作流判定标准/非标门、应用价目表、记录可复现的运行摘要，并写出新的标注 DXF。`cad-quotation` Agent 预设提供 CAD 工具与技能。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Web 组合（[`dsh-web-app`](../../bundle/web-app/README.zh.md)）挂载本包。左侧栏入口 **CAD门制报价** 打开带 key 的主页面 `cad-quotation`。先新建项目，再上传或拖入 DXF / DWG 图纸。项目、门行、报价参数和工作流运行记录都保存在 `$DSH_HOME/cad-quotation/cases.json`。原始上传字节按 SHA-256 存到 `sources/`，预览和 DXF 底稿存到 `previews/`、`dxf/`，工作流标注存到 `annotations/`。刷新或重新打开应用会恢复项目列表、运行记录和最新项目。

API 位于 `/api/cad-quotation` 下，只允许 owner 身份访问。上传接受不超过 50 MB 的 DXF 与 DWG。DXF 在 Host 解析；DWG 由 LibreDWG WebAssembly（`@mlightcad/libredwg-web`，GPL-3.0）解码、生成 SVG 预览，并尝试导出 DXF 复用门提取与标注。报告中的每一行会变成一条待确认门行，包含标注或块名、已知公称宽高、数量和图层。待确认门行不计入报价，确认后才计入；已忽略门行仍可见但同样不计入。每条门行保留来源、置信度、备注以及所属块插入点或标注点的归一化标记。

再次上传同一张图纸时，类型与公称尺寸相同的提取行会保留审核状态和价格，手工行也会保留；提取失败时保留原门表并设置 `extractionUnavailable`，不再清空。DWG 预览会在归一化 INSERT 点或标注点显示编号标记并合并重叠徽标。它还会在推断出的每张楼层平面外侧显示只含型号的标注栏：同一平面内同型号共用一个标注，每樘门各有一条引线连到标注框。排布会读取预览几何，优先把标注栏放在平面周围的空白区域，依次尝试左、右、上、下，最后退回右侧。点击标记、引线标注或门表行即可选中该门行。滚轮缩放、−/+ 按钮、拖动平移和 **适应窗口** 只变换一个固定尺寸图层，并在 400 毫秒没有缩放输入后重新栅格化。DXF 没有交互预览；它的头部范围或门坐标会提供 viewBox，用于归一化锚点和标注。提取遗漏的门可用 **新增空白门行** 补录。

### Quote calculation

`computeCadQuote` 只按已确认门行计算当前报价。门行金额为数量乘单价；门项小计为各已确认门行金额之和；折扣为小计乘 `discountPct / 100`；安装费为数量乘 `installationPerDoor` 后求和；应税金额为 `max(0, 小计 - 折扣) + 安装费`；税额为应税金额乘 `taxRatePct / 100`；合计为应税金额加税额。币种为 CNY。报价汇总还统计待确认、已确认、已忽略和已确认但未填单价的门行。**导出 CSV** 按 UTF-8 写出当前项目的已确认门行及表头。

### Deterministic quotation workflow

**确定性报价工作流** 面板为当前项目发送一条自然语言指令，并显示最近一次运行、定价行、问题、五个步骤摘要、合计和标注 DXF 下载。`compileCadWorkflowInstruction` 只接收受约束的控制项：确认/不确认、标注/不标注、`taxRatePct`、`discountPct`、`installationPerDoor`；它不选择步骤，也不改数据。启用标注时，DXF 会新增与预览相同的仅型号标注栏、每樘门一条引线 LINE、标注框边线和报价摘要，均位于 `CAD-QUOTATION` 图层，原有实体不变。固定的 `cad.quote` v1 流水线为 `snapshot → classify → price → annotate → commit`。

`cad.quote` 只读取一次项目快照，按业务字段排序门行与定价行，并对规范化 JSON 计算 SHA-256。时间戳、随机 id、文件名和措辞不进入业务摘要。具有相同价目表和参数的等价全新输入会得到相同的 `inputDigest` 和 `outputDigest`；同一项目重复运行得到相同 `outputDigest`。每次运行记录 `priceBookDigest`、参数、状态、定价行、汇总、问题、标注明细和 `workflowVersion`/`rulesVersion`；运行记录不可修改。

### Price book and recognition rules

`src/pricing.ts` 拥有 CNY 价目表。类型、宽、高同时精确匹配的按标准项计价；其他宽高已知的门均为**非标**，使用 `max(minPrice, ceil((basePrice + widthM * heightM * areaRatePerM2) / roundingUnit) * roundingUnit)`。缺少或非正宽高会生成复核问题，绝不猜价。内置的 `demo-2026.1` 价目表（M0921、M1021、M1521、FM1021 加非标规则）只是演示，不是工厂确认价格。

门块是模型空间中的 `INSERT`，块名包含 `门` 或 `door`，或以 `M`、`FM`、`JM`、`DM`、`TLM`、`BYM`、`SM`、`DK` 后接可选分隔符与数字开头。布局空间（组码 67 = 1）的 `INSERT` 会被忽略。`M0921` 这类名称解析为公称 900 × 2100 mm；`900x2100` 以及三位或四位宽度也会被读取。门块 `ATTRIB` 中标记为 `W`、`WIDTH`、`宽`、`宽度`、`洞口宽`、`洞口宽度`（以及对应高度标记）的值优先于块名；`cm`/`m` 后缀和 `$INSUNITS` 图纸单位会把裸数值换算为毫米。未知或无单位图纸按毫米处理；缺少尺寸时报告，不猜测。

模型空间中可见的 `TEXT` 和 `MTEXT` 标注也会提供门行。标注必须是带四位数字的门编号，防火等级可放在数字前或后：例如 `FM1034` 为 1000 × 3400 mm，`FM1523乙` 为 1500 × 2300 mm，`FM乙1023` 为 1000 × 2300 mm。支持的前缀为 `MLC`、`TLM`、`BYM`、`FM`、`LM`、`YM`、`JM`、`DM`、`SM`、`DK` 和 `M`；两位数字分别以 100 mm 为步长编码宽和高。位于图框 `$EXTMIN`/`$EXTMAX` 范围外的标注会被忽略，避免把图框外的门窗表计入；生成的 `CAD-QUOTATION` 标注不会再次算作来源标注，同一位置的重复标注只计一次。只要存在至少一个可见门标注，就由标注提供门表，不再追加块提取行，避免通用门窗库块重复计数。标注不提供文字描述或价格。

### CAD specialist preset

Web 组合注册名为 **CAD 解析与预览** 的 `cad-quotation` Agent 预设。它使用只面向 CAD 的人设、仅公开 `cad_quotation`、`cad_quote_workflow` 与 `skill` 的工具注册表、根目录设在本包的 CAD 技能提供器和上下文压缩。`cad_quotation` 支持 `list_cases`、`create_case`、`import_drawing`、`get_case`、`add_manual_door`、`update_door`、`delete_door`、`set_door_status` 和 `update_quote_settings`。`cad_quote_workflow` 支持 `run`、`list_runs` 和 `get_run`；Agent 传入指令和可选的类型化覆盖项，得到不可变的运行记录。工作台和这两个工具通过 owner API，或在工具进程内直接读写同一份存储。

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>实现细节 — 点击展开</summary>

`src/domain.ts` 定义项目、图纸、门行、报价参数和报价汇总记录以及纯函数报价计算。`src/callout-layout.ts` 按门锚点推断楼层平面分组、采样预览占用并计算外部仅型号标注栏和引线。`src/pricing.ts` 拥有带版本的标准/非标价目表与定价规则。`src/workflow.ts` 定义运行记录类型和受约束的指令编译器。`src/host/workflow-engine.ts` 负责规范化 JSON、摘要、五节点确定性流水线和原子提交；`src/host/annotate-dxf.ts` 在 ENDSEC 前插入标注 TEXT、LINE 和框线实体而不改原有实体。`src/host/store.ts` 原子写入 cases.json、按内容寻址的源文件/预览/DXF、工作流运行记录和标注，并在失败时回滚内存状态。`src/host/api.ts` 在现有 owner-only 项目、上传、审核和设置路由旁增加 `POST /api/cad-quotation/cases/:id/workflow`、`GET /api/cad-quotation/cases/:id/workflows`、`GET /api/cad-quotation/workflows/:runId` 及其 `/annotation` 下载。上传逻辑（api 与 tools 内）持久化原始字节、解码/导出的 DXF 文本和 viewBox；`src/host/dwg-reader.ts` 返回 SVG 和导出的 DXF 文本。`src/host/tools.ts` 注册 `cad_quotation` 与 `cad_quote_workflow`；`src/host/dxf-extents.ts` 提供来自头部和门坐标的 viewBox。`src/client/cad/CadCalloutOverlay.tsx` 渲染预览标注，`src/client/cad/CadWorkflowPanel.tsx` 渲染工作流面板，`src/client/cad/cad-api.ts` 提供类型化浏览器调用。CAD 预设在 `packages/bundle/web-app/presets/cad-quotation.patch.yml`；技能在 `skills/cad-quotation/SKILL.md`。

- [Source](src/client/cad/CadWorkbenchPage.tsx)
- [Deterministic engine](src/host/workflow-engine.ts)
- [Price book](src/pricing.ts)
- [Host store](src/host/store.ts)
- [Parser](src/client/cad/parser.ts)
- [Tests](tests/)

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Client slots](../../../docs/subsystems/slots.zh.md) — 侧栏列表和带 key 的主页面注册。
- [Agent preset registry](../../../packages/preset/agent-preset-registry/README.zh.md) — 预设组合如何声明与审计。
- [Task interface](../ui-schedule/README.zh.md) — 同类的整页侧栏面板。

-----

<a id="model-experience"></a>
## Model Experience

### Tool schemas and results

#### What the model sees

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-client-ui-cad-quotation) 记录了 Host 注册的 `cad_quotation` 和 `cad_quote_workflow` 工具。`cad_quotation` 读写与工作台相同的项目：列出/创建项目、导入本地 DXF/DWG 路径、读取项目、添加/修改/删除门行或改状态、更新报价参数。`cad_quote_workflow` 运行或读取确定性报价流水线，返回包含运行 id、状态、步骤、定价行、汇总、问题、摘要和标注明细的 JSON 文本，不包含预览 SVG 字节。CAD 预设增加只面向 CAD 的人设和技能提供器，不添加自动消息。只有调用工具时，工作台读取或修改的数据才进入模型请求。

#### Token effect

固定的工具 schema 占用请求 token。每次调用还会追加参数和 JSON 结果；`get_case` 与一次完整工作流运行随门表增长，`list_cases` 和 `list_runs` 返回摘要。`cad_quote_workflow` 的 `run`/`get_run` 返回一条完整运行；`list_runs` 最多返回 20 条摘要。

#### KV Cache effect

工具可用性不变时 schema 保持不变。调用会追加普通工具调用和结果历史；启用或停用工具、切换预设会改变 schema 前缀。修改已保存的报价或新增工作流运行不会改变系统提示。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **演示价目表** — 内置 `demo-2026.1` 标准项和非标常量只是示例。没有工厂价目表导入界面或审批流程；正式报价前请替换价目表。
- **仅基于块或标注识别** — 自动门行来自带门名称的模型空间 INSERT 块及其 ATTRIB 值，或图框范围内可见的 TEXT/MTEXT 门编号标注。有可见门标注时，标注优先于块提取结果。识别的标注要求四位数字；仅含标签的文字、非标准编码格式、没有可识别标注或带门名称块的门、嵌套块定义、MINSERT、动态/匿名块和门框构件几何不会被识别。图纸标记是插入点或标注点，不是实测门边界。
- **启发式引线标注排布** — 楼层平面范围由相邻门锚点聚类推断，不使用图签或图框边界。有 DWG 预览时，标注排布会采样预览几何寻找空白；只有 DXF 的图纸没有预览占用数据，只使用较简单的间距。平面排布较密时，标注栏仍可能紧邻图形细节，且标注只显示型号。找不到无冲突位置时，标注栏退回右侧，确保每个已聚类门仍有标注。
- **启发式尺寸与单位** — 块名和标注编码默认按毫米；未知或无单位图纸也按毫米。裸 ATTRIB 数值在 `$INSUNITS` 为 mm/cm/m/in/ft 时换算。计价前应对照图纸核对公称值。
- **DXF 没有交互预览** — DXF 上传会得到用于标注的 viewBox 和锚点，但只有 DWG 显示交互 SVG 查看器。DWG 标注使用 LibreDWG 导出的 DXF；导出失败时工作流报告 `dxf-unavailable`，不改 DWG。
- **确定性范围** — 相同图纸数据、价目表和编译后的参数产生稳定的业务摘要；id、时间戳和标注文件名会变化。本地自然语言编译器只识别已列出的关键词与数字。Agent 可以传类型化覆盖项，但任何调用者都不能选择图节点或规则。没有跨进程执行锁，也没有已签发报价的不可变审批。
- **本地单用户持久化** — 项目和运行记录保存在 DSH 主目录下的单个 JSON 文件，HTTP 仅允许 owner 访问。没有多租户、角色权限、共享或并发写支持；写入假设一名用户编辑一个项目。上传文件按内容寻址，删除项目时保留。
- **同步上传解析与 WASM** — 首次读取 DWG 时加载 WASM 模块，所有读取通过一个共享文件系统串行执行。Host 每次上传同步解析，大文件可能阻塞请求；高倍率栅格化也可能占用较多内存。
- **没有清理或历史对比界面** — 原始字节、DXF 底稿、预览和标注文件会持续积累在 CAD 数据目录；运行记录不可变，但没有清理或对比 UI。
- **第三方许可** — `@mlightcad/libredwg-web` 使用 GPL-3.0；发布打包应用前须确认分发义务。

<a id="dev-note"></a>
### Dev Note

<details>
<summary>给维护者的工作上下文 — 点击展开</summary>

None.

</details>
