---
description: "左侧栏差旅报销审核工作台：确定性重算、证据核对与不可变运行记录。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-travel-audit

[English](README.md) | 中文

## Summary

增加一个全局左侧栏入口和一个带 key 的整页**差旅报销工作台**。Host 在 `$DSH_HOME/travel-audit/` 下持久化案件、按内容寻址的附件字节、一份共享的报销标准快照和不可变的审核运行记录。它解析报销表、电子发票 PDF 文字，把解析证据与审核人的手工覆盖合并，再按固定且确定性的规则核对申报合计、油补、车补、按天补贴、通行费、车船票、住宿上限和月度上限。`travel_audit` Agent 工具与浏览器工作台读写同一份存储。Web bundle 还交付名为 **差旅报销智能体** 的 `travel-audit` agent preset：它的人设只公开 `travel_audit` 和随包附带的 travel-audit skill，用后者向财务用户说明案件、证据、标准和运行工作流。

## Table of Contents

- [Use this package](#use-this-package)
- [Deterministic audit workflow](#deterministic-audit-workflow)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

在左侧栏打开**差旅报销审核**。先导入共享的《业务员报销标准》工作簿，再新建案件，然后通过文件选择、文件夹选择或本机已解压文件夹绝对路径导入报销表、发票 PDF 和图片。手工上传或文件夹导入不会自动解压 RAR、ZIP，请先解压；通过钉钉连接器导入附件时会自动解压。工作台会列出每个来源文件的类型和解析警告，显示解析出的票据页码、发票号、金额和来源，并通过仅 owner 可访问的链接打开原文件。

默认落地页是**审批队列**，显示钉钉中状态为 RUNNING 的差旅审批（最近 30 天、每个钉钉应用最多 20 条）。进入页面不会自动读取或审核：点击**执行审核流程**后才拉取并处理。切换**钉钉公司**选择器后会立即按所选公司筛选可见的审批卡片、状态计数和通过率，不会自动开始执行；该选择器也决定下一次执行的范围。如果当前卡片来自另一个范围的上一批结果，队列会提示这是对上次结果的筛选，并在按当前选择执行前隐藏上次批次的汇总表链接。每条审批会导入为案件、下载附件并分类保存到所选工作区，读取小布外勤考勤摘要（打卡天数与未打卡日期）用于展示，并在输入摘要为新值或发生变化时运行固定审核。考勤不参与审核规则，也不影响审核要点或结论。每张审批卡片展示面向财务的概览：金额、票据覆盖、审核要点数量、最重要的两条需关注项，以及带工作区实际路径的原件打开链接。**查看案件**默认打开**概览**；**审核依据**和**钉钉与考勤**保留在默认收起的**更多**入口中，**材料与票据**和**审核结果**仍直接显示。审核完成后，队列还会显示通过率和汇总表链接。

**审核依据与手工校正**卡片显示实际生效的审核输入。保存后只覆盖当前案件的手工值；**恢复自动解析**会清除这些覆盖。审批单手写公里数及其他无法解析的事实由人工填写。点击**运行审核**执行固定规则；历史运行可重新选择，相同业务输入会产生相同摘要。案件、附件、标准和运行均存本机文件：`state.json` 保存索引，`files/` 保存 SHA-256 内容寻址的原始字节。

### DingTalk approvals and XiaoBu attendance

**钉钉与考勤**标签页列出已配置钉钉应用中的近期审批，不只包含 RUNNING 子集。每条审批卡片可以用官方 `applink.dingtalk.com/approval/detail` 深度链接打开，也可以导入为新案件。导入会读取审批表单里的报销人、部门、出差事由、出差期间、申报合计和审批单申报金额，然后下载并解压附件；`.rar`、`.zip`、`.7z` 使用系统自带的 `tar` 可执行程序解压（没有 UTF-8 文件名标志的 Windows ZIP 会显式使用 UTF-8 字符集选项，且忽略 `__MACOSX` 元数据）。压缩包内还可以继续包含压缩包；顶层及嵌套的 `.rar`、`.zip`、`.7z` 会递归解压，最多三层，无法读取的嵌套压缩包会作为注意事项警告，不中断导入。导入记录与审批实例关联，原案件仍存在时同一审批不会再次创建案件；后续批量处理会为重试成功前没有文件的已关联案件重试附件。审批卡片会显示已导入状态。选择工作区后，手动导入成功时也会把原件复制到工作区并记录实际路径。

**审核工作区**栏通过主机目录选择器选择目录，并提供最新汇总表链接。重新执行审核流程时，每条审批的原件会复制到 `差旅报销审核/附件/<审批月份>/<公司>/<审批发起日期>_<报销人>_<案件 id 前缀>/<类别>/`。月份和员工文件夹日期都取钉钉审批 createTime 换算到主机本地时区后的日期；没有审批元数据的手工案件回退到案件创建日期。日期前缀变化时，新路径写入后会删除旧的员工文件夹及空父目录；OCR 重新分类导致文件移到其他类别时，也会清理旧类别目录中的同内容副本和空目录。类别包括 `01-报销单`、`02-审批单`、`03-住宿发票`、`04-交通票据`、`05-通行费`、`06-停车费`、`07-其他票据`、`08-付款记录`、`09-未识别材料`、`10-其他材料`、`11-综合票据` 和 `12-待识别票据`。每个文件记录都会保存工作区绝对路径；正常点击“用本地查看器打开”会调用仅 owner 可访问的 `POST /api/travel-audit/workspace/open` 路由，由操作系统默认程序打开工作区副本（如 XLSX 用 Excel，PDF 用 PDF 查看器）。工作区汇总表链接以及**材料与票据**里的文件和票据链接也使用同一套本地查看器点击处理。仅 owner 可访问的 `GET /api/travel-audit/workspace/file` 和 `GET /api/travel-audit/workspace/summary` 路由仍会流式返回同一份副本，供显式浏览器回退使用（例如 Ctrl 点击，或本机没有可用默认程序时）。每次审核完成后写入 `差旅报销审核/差旅报销审核汇总.xlsx`，含 `审核汇总` 表（金额、结论、不通过/人工/通过点、原件路径、考勤、钉钉链接、审批文件夹）和 `批次概览` 表（数量、通过率、合计、规则版本）。

在**钉钉与考勤**标签页里点击**同步考勤**，会按当前案件的报销人和出差期间读取小步外勤的有效打卡与未打卡记录，只在案件上保存展示摘要：有打卡的天数和未打卡的日期。考勤只作参考信息，不进入生效审核事实、输入摘要或审核要点，也不会改变结论。批量队列会在案件还没有考勤摘要时读取一次；**同步考勤**按钮可刷新。连接器配置保存在 `$DSH_HOME/travel-audit/connectors.json`（不在本包内），结构包括 `version`、`dingtalk[{id,label,clientId,clientSecret,processCode,corpId}]` 和 `xiaobu{label,appId,appSecretKey,apiBase}`。审批队列工具栏的**钉钉凭证**入口可在没有任何案件和公司时新增第一家钉钉公司，**钉钉与考勤**标签页也可新增、编辑或移除公司；编辑时 Client Secret 留空会保留已保存的密钥。工作台 API 和页面都不返回客户端密钥。打包桌面客户端可能使用独立的默认 `DSH_HOME`（Kinwork 为 `~/.kinwork-dsh`），不会自动读取 `~/.dsh/travel-audit` 的旧凭证或案件；请在新 home 的界面录入，或将旧 `travel-audit` 数据迁移过去。连接器只在执行审核流程、手动刷新、导入和同步时按需请求。钉钉审批列表接口单次最多查询 120 天；工作台默认查询最近 30 天，并且每个钉钉应用最多取第一页的 20 条审批。

### Deterministic audit workflow

固定流水线 `travel.audit` v1（规则版本 3）为 `snapshot → match standard → evaluate rules → summarize → commit`。它读取一次不可变案件快照，把报销人与唯一标准表行匹配，执行固定规则，并追加一条不可变运行记录。模型措辞不能选择规则。运行记录包含 `inputDigest`、`outputDigest`、规则/工作流版本、生效事实、匹配标准行及摘要、票据汇总、审核要点、五步摘要和按错误项试算的应付金额。

每条审核要点包含稳定代码、三种状态之一（`pass` 通过、`fail` 错误、`manual` 人工核对）、保留在要点摘要中但不再作为第二次通过门槛的标记、类型化数值参数、原始证据引用（单元格坐标、文件名、发票号）以及可选的量化差额。任意硬性规则出现错误时为**不通过**；缺少报销人、申报合计、出差期间或匹配标准行，或仍有无法确认金额的未读票据时为**需人工复核**；否则为**AI审核通过**。通过结果仍保留并展示全部人工提示，不把它们隐藏，也不再把它们作为第二次通过判定。试算应付只扣减已量化错误项，不是审批结论。摘要不包含运行 id、时间戳和证据文件名，因此等价的新输入和重复运行可以比较。

当前自动规则覆盖：申报合计与解析分项；报销表期间与审核期间；审批单申报金额；公里数 × 单价的油补（规则版本 3 不再扣缺卡天数）；单独或并入油补栏的固定车补；按天餐补与市内交通补贴；通行费申报与可读票据/通行费汇总单；通行费明细与汇总；车船票/机票与票据；住宿申报与标准 × 晚数；月度上限。此外还包括发票号去重，以及对未读票据、未分类文件、付款截图和未核验的其他/停车费用的提示。金额核对允许正常的一元四舍五入；通行费和车船/机票只与可靠可读的票据比较，仍存在未读或未分类材料时，差额改为人工提示而不是硬性不通过。审核前会先做确定性的重新解析，使解析器改进自动更新已有案件。带文本层的 PDF 报销表会和票据一起被识别：带标签的汇总行与打印合计能核对一致时转成报销表事实，未能核对的金额留给人工补录。提取时会加载 pdfjs 自带的中文 CMap 与标准字体数据，铁路电子客票等文字层可直接识别，不进入 OCR。Windows 上会对独立截图以及文字层无法得到可用发票的短 PDF 运行 OCR（后者由内置 LibreOffice 以 120 DPI 渲染）：能识别出票号、金额或票种的页面生成来源为“截图 OCR”的票据，付款和审批截图分别归类为对应类型。OCR 金额优先用中文大写金额校验，并修复常见的 Y/O/I 等识别混淆；仍无法确认金额的票据保持未读，并使案件进入**需人工复核**。独立截图的 OCR 文本保存在文件记录上，后续重新解析无需重复识别。

<a id="understand-the-implementation"></a>
## Understand the implementation

`src/domain.ts` 拥有案件、票据、标准、审核要点和运行类型，以及事实合并和标准备注解析。`src/host/extract.ts` 使用 ExcelJS 读取 XLSX、使用 `pdfjs-dist` 读取 PDF 文字；它按识别出的表头解析员工行，向下继承合并的部门单元格，并保留证据坐标。`src/host/engine.ts` 拥有规范化 JSON、SHA-256 摘要、固定规则与结论。`src/host/store.ts` 拥有原子写入的 `state.json`、内容寻址字节、解析编排和不可变运行。`src/host/api.ts` 暴露 `/api/travel-audit` 下的仅 owner 路由，`src/host/tools.ts` 注册 `travel_audit`。`src/host/workspace.ts` 拥有所选目录、分类附件副本、原件路径查找和 Excel 汇总表；`src/evidence.ts` 把审核证据映射到实际文件。`src/client/travel/` 包含工作台页、事实表单、材料/票据表与结果面板；`src/client/locales.ts` 拥有双语文案。

- [来源](src/client/travel/TravelWorkbenchPage.tsx)
- [确定性引擎](src/host/engine.ts)
- [工作簿/PDF 解析](src/host/extract.ts)
- [Host 存储](src/host/store.ts)
- [Host API](src/host/api.ts)
- [工作区导出与汇总](src/host/workspace.ts)
- [证据匹配](src/evidence.ts)
- [测试](tests/)

<a id="further-exploration"></a>
## Further Exploration

- [CAD 门制报价工作台](../ui-cad-quotation/README.zh.md) — 同类的持久化确定性工作台。
- [客户端 slots](../../../docs/subsystems/slots.zh.md) — 带 key 的主页面与侧栏入口。
- [任务界面](../ui-schedule/README.zh.md) — 另一个整页侧栏工作台。

<a id="model-experience"></a>
## Model Experience

### Tool schemas and results

#### What the model sees

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-client-ui-travel-audit)记录 `travel_audit` 的完整 schema。Host 注册一个 `travel_audit` 工具，动作为 `list_cases`、`create_case`、`import_directory`、`set_standard`、`get_case`、`run_audit`、`list_runs` 和 `get_run`。`get_case` 返回解析后的报销事实、票据、手工状态和匹配标准行。`run_audit` 返回完整不可变运行，包括审核要点、证据和摘要。`list_runs` 返回有界摘要。原始附件字节和 PDF 文字不会进入工具结果。

#### Token effect

固定工具 schema 占用请求 token。一次完整运行结果会随审核要点、票据和标准备注数量增长；`list_cases` 与 `list_runs` 保持精简。只有调用工具时，工作台数据才会进入模型请求。

#### KV Cache effect

插件启用期间，工具可用性和 schema 保持不变。工具调用与结果追加为普通会话历史；导入文件或修改事实不会改变系统提示。

## Known Limitations and Deferred Work

- **连接器与队列覆盖范围有限** — 审核由用户触发：进入页面不会主动请求钉钉或执行审核，页面打开期间没有定时轮询。每次覆盖最近 30 天、每个钉钉应用最多 20 条审批，并内存缓存 30 秒。批处理进度和结果卡保存在运行中的 Host 进程内，重启后丢失；工作区副本与 Excel 汇总仍保留。钉钉审批表单不包含“审批单公里数”，仍需审核人填写；钉钉“图片”字段中的 URL 不下载；附件包使用本机 `tar` 可执行程序解压。
- **工作区导出是单向副本** — 所选目录的绝对路径保存在 `$DSH_HOME/travel-audit/workspace.json`。反复执行会覆盖同名副本和汇总表；删除案件或修改附件不会删除旧的工作区副本，更换目录在下一次执行时生效。没有文件监视、冲突合并或远程工作区支持。
- **考勤仅作展示** — 小步同步只在案件上保存有打卡的天数和未打卡日期供查看；考勤不进入生效审核事实、输入摘要或审核要点。未自动判断请假/出差豁免或城市匹配。
- **确定性解析能力有限** — 带文本层的 PDF 和由报销工作簿导出的带文本层 PDF 直接抽取。Windows 上，文字层无法得到可用发票的短 PDF（含“图片转PDF”或嵌入字体无法抽取的票据）会由内置 LibreOffice 以 120 DPI 渲染后 OCR；OCR 仍可能误读票号、日期或小字，无法确认金额的票据会保持未读并使案件进入**需人工复核**。非 Windows 或渲染/OCR 不可用时不进行该兜底；金额可手工补录。
- **截图 OCR 依赖 Windows** — Windows 上 JPG/PNG/WebP 独立截图和上述 PDF 页面都使用系统内置中文 OCR；能识别出票据要素的页面会转成来源为“截图 OCR”的票据，付款和审批截图归类为对应类型。其他截图仍为未分类，付款截图不会自动与发票配对。其他平台或 OCR 不可用时，图片仍列出供人工查看。
- **报销表解析为启发式** — 依赖识别到的表头、类日期明细行和汇总标签。非标准版式可以通过手工事实校正，但全新的工作簿布局可能需要改解析器。
- **未实现完整差旅政策引擎** — 未自动完成城市/逐日打卡匹配、席别超标、行程与日期闭合、逐票购销方/税号核验、付款截图重复和同月累计额度。含城市加价/双人条款的住宿上限会标记为人工核对，不进行猜测。月上限只检查本案件申报金额。
- **手工导入不解压、不内嵌 PDF 预览** — 手工文件或文件夹导入不会解压 RAR/ZIP；原件通过 Host 桌面的默认程序打开，应用内没有 PDF 渲染器。当文件类型没有关联的默认程序时，会回退到浏览器流式副本链接，可能表现为下载文件。界面也不支持删除文件、编辑既有票据或删除运行。
- **本机单用户持久化** — 使用一个 JSON 状态文件与内容寻址字节，仅 owner 可访问，假设单名本地审核人。没有多用户锁、可配置的导出模板或服务端审批轨迹。

<a id="dev-note"></a>
### Dev Note

<details>
<summary>维护者工作上下文</summary>

运行 `pnpm --filter @deepseek-ai/dsh-client-ui-travel-audit bundle` 构建 `lib/index.js` 和 `lib/client.js`。修改 Host 源码后必须先运行 `tsc -b packages/client/ui-travel-audit` 再打包，避免用到旧的 `lib/types` 编译结果。详见[可行性与分阶段路径](FEASIBILITY.zh.md)。

</details>
