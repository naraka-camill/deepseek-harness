---
description: "Left-sidebar travel expense audit workbench: deterministic recalculation, evidence review, and immutable runs."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-travel-audit

English | [中文](README.zh.md)

## Summary

Adds a global left-sidebar entry and a keyed full-page **Travel audit** workbench. The Host persists cases, content-addressed attachment bytes, one shared reimbursement-standards snapshot, and immutable audit runs under `$DSH_HOME/travel-audit/`. It extracts claim workbooks and electronic-invoice PDF text, reconciles parsed evidence with reviewer overrides, and evaluates fixed deterministic rules for claims, fuel subsidy, car allowance, daily allowances, toll, transport tickets, accommodation caps, and monthly caps. A `travel_audit` Agent tool reads and runs the same store as the browser workbench. The Web bundle also ships the `travel-audit` agent preset named **差旅报销智能体**: its persona exposes only `travel_audit` and the bundled travel-audit skill, which documents the case, evidence, standard, and run workflow for finance users.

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

Open **Travel audit** in the left sidebar. Import the shared standards workbook (`业务员报销标准.xlsx` or a workbook with the same header semantics), create a case, then import the reimbursement workbook, invoice PDFs, and images through the file picker, a folder picker, or an absolute local extracted-folder path. Manual file and folder imports do not unpack archives; extract them first. DingTalk connector imports do unpack attachments. The workbench lists each source file with a kind and extraction warnings, shows parsed invoices with their page, invoice number, amount, and source, and renders the original file through an owner-only link.

The default **Approval queue** loads DingTalk travel approvals whose status is RUNNING (last 30 days, up to 20 per DingTalk app). It does nothing on page entry: click **Run audit workflow** to fetch and process them. Changing the **DingTalk company** selector immediately filters the visible cards, status counts, and pass rate to that company; it never starts a run. The selector also determines the scope of the next run. When the visible cards come from a batch with another scope, the queue says they are filtered from the previous run and hides that batch's summary link until a run for the current selection finishes. Each approval is imported as a case, its attachments are downloaded and classified into the selected workspace, its XiaoBu attendance summary is read for display, and the fixed audit runs when the input digest is new or changed. Attendance is reference data and never changes findings or the conclusion. Each approval card shows a finance-facing overview: amounts, invoice coverage, finding counts, the top two cautions, and links with the actual workspace path to original evidence. **View case** opens the audited case on **Overview**. **Audit inputs** and **DingTalk & attendance** remain available inside the default-collapsed **More views** disclosure; **Materials & invoices** and **Audit result** stay visible. After a run the queue shows the pass rate and a link to the generated summary workbook.

The **Audit inputs and manual corrections** card shows effective facts. Saving it stores manual overrides for this case only; **Restore parsed facts** clears those overrides. Supply the approval-form kilometre reading and any other missing facts manually when they cannot be parsed from the source material. **Run audit** evaluates the fixed rules. Run history keeps old results selectable, and identical business inputs produce the same digests. Cases, attachments, standards, and runs are local files; `state.json` holds the index and `files/` holds SHA-256 content-addressed blobs.

### DingTalk approvals and XiaoBu attendance

The **DingTalk & attendance** tab lists recent approvals from the configured DingTalk apps, not only the RUNNING subset. Each card can open the official `applink.dingtalk.com/approval/detail` deep link or import the approval as a new case. Import reads the approval form for the applicant, department, purpose, period, claimed total and approval total, then downloads and extracts attachments; `.rar`, `.zip` and `.7z` archives use the system `tar` executable (Windows ZIPs without the UTF-8 name flag are read with an explicit UTF-8 charset option, and `__MACOSX` metadata is ignored). Archives can contain further archives; top-level and nested `.rar`, `.zip`, and `.7z` packages are unpacked recursively up to depth three, and an unreadable nested archive becomes an attention warning instead of stopping the import. Each import is linked to its process instance, so the same approval does not create a second case while its case exists. A later batch retries attachments for a linked case that still has no files. The card can also show imported case state. When a workspace is selected, a successful manual import also mirrors the originals and exposes their actual workspace paths.

The **Audit workspace** bar chooses a directory with the host directory picker and exposes a link to the latest summary workbook. Re-running the workflow copies every approval original into `差旅报销审核/附件/<approval month>/<company>/<approval initiation date>_<applicant>_<case id prefix>/<category>/`. Both dates come from the DingTalk approval createTime converted to the host's local date; a manual case without approval metadata falls back to its case creation date. When the date prefix changes, the superseded employee folder and empty parent folders are removed after the new path is saved; when OCR reclassification moves a file to another category, same-content copies left in the old category folder and empty directories are also removed. Categories are `01-报销单`, `02-审批单`, `03-住宿发票`, `04-交通票据`, `05-通行费`, `06-停车费`, `07-其他票据`, `08-付款记录`, `09-未识别材料`, `10-其他材料`, `11-综合票据`, and `12-待识别票据`. Every file record keeps its absolute workspace path; a normal click on the **Open in local viewer** link calls the owner-only `POST /api/travel-audit/workspace/open` route, which hands the workspace copy to the operating system's default application (for example Excel for an XLSX or a PDF viewer for a PDF). The same local-viewer click handling covers the workspace summary link and the file and invoice links in **Materials & invoices**. The owner-only `GET /api/travel-audit/workspace/file` and `GET /api/travel-audit/workspace/summary` routes still stream the same copies when used explicitly as a browser fallback (for example Ctrl-click, or when no local application is available). Each completed run writes `差旅报销审核/差旅报销审核汇总.xlsx` with an `审核汇总` sheet (amounts, conclusion, failed/manual/pass points, original-file paths, attendance, DingTalk link, approval folder) and a `批次概览` sheet (counts, pass rate, totals, rule version).

**Sync attendance** in the **DingTalk & attendance** tab reads XiaoBu valid and missing-punch records for the case's applicant and travel period. It stores only a display summary on the case: the number of days with at least one punch and the dates with missing punches. Attendance is reference information only: it is excluded from effective audit facts, input digests and findings, and cannot change the conclusion. A queue run reads attendance when a case has no summary yet; the **Sync attendance** button refreshes it. Connector configuration lives in `$DSH_HOME/travel-audit/connectors.json` (not in this package), with `version`, `dingtalk[{id,label,clientId,clientSecret,processCode,corpId}]` and `xiaobu{label,appId,appSecretKey,apiBase}`. The queue toolbar’s **DingTalk credentials** entry can add the first company even with zero cases or companies; the **DingTalk & attendance** tab can also add, edit, or remove companies. Leaving the Client Secret blank while editing retains the saved secret. Neither the workbench API nor the page returns a saved client secret. A packaged desktop client may use a separate default `DSH_HOME` (Kinwork uses `~/.kinwork-dsh`) and will not automatically read old credentials or cases under `~/.dsh/travel-audit`; enter them in the new home’s UI or migrate the old `travel-audit` data. Connector requests happen only from explicit actions: the workflow run, refresh, import, and sync. The approval-list API accepts at most a 120-day range; the workbench queries the last 30 days and the first page of up to 20 approvals per DingTalk app.

### Deterministic audit workflow

The fixed `travel.audit` v1 pipeline (rules v3) is `snapshot → match standard → evaluate rules → summarize → commit`. It reads one immutable case snapshot, matches the applicant to one standard row, evaluates fixed rules, and appends the result as an immutable run. Model prose never selects rules. The run records `inputDigest`, `outputDigest`, rule/workflow versions, resolved facts, matched standard row and standard digest, invoice summary, findings, five step digests, and an indicative payable amount.

A finding has a stable code, one of three states (`pass`, `fail`, `manual`), a material flag retained in the finding digest but no longer used as a second pass gate, typed numeric parameters, raw evidence references (cell coordinates, file names, invoice numbers), and an optional quantified impact. The conclusion is **Not passed** when any hard rule produces an error, **Needs human review** when the applicant, claimed total, travel period, or matched standards row is missing, or when any invoice amount remains unreadable, otherwise **AI review passed**. Manual cautions stay visible in a passed result and are not hidden; they are advisory rather than a second pass condition. The indicative payable amount subtracts only quantified error impacts; it is not an approval decision. Digests exclude run ids, timestamps, and evidence file names, so equivalent fresh inputs and repeated runs stay comparable.

The evaluated rules cover claim total versus parsed components; claim period versus the audit period; approval declared total; fuel subsidy from kilometres × rate (rules v3 does not apply an attendance penalty); separate or bundled fixed car allowance; meal and local-transport allowances per day; toll claimed versus readable invoices or toll-summary totals; toll detail rows versus summary; ticket/flight claims versus transport invoices; accommodation claimed versus standard × nights; and monthly caps. The rules also deduplicate invoices by invoice number and expose unreadable invoices, unclassified files, payment screenshots, and unverified other/parking claims. Amount checks allow normal one-yuan rounding and compare toll/ticket claims only against reliably readable invoices; when unreadable or unclassified material remains, a shortfall becomes a manual caution instead of a hard failure. Deterministic re-extraction runs before an audit so parser improvements update existing cases. PDF reimbursement forms with a text layer are recognized alongside invoices: labelled summary rows and the printed total become claim facts when they reconcile, while unreconciled components stay for manual entry. The PDF reader loads its bundled Chinese CMaps and standard font data, so railway e-tickets can be parsed directly from their text layer without OCR. On Windows, standalone screenshots and short PDFs whose text layer cannot yield a usable invoice are OCRed (the latter are rendered by the bundled LibreOffice at 120 DPI): pages with readable invoice fields become invoice records with source Screenshot OCR, and payment or approval screenshots are classified as those kinds. OCR amounts are checked against the uppercase RMB total and common Y/O/I recognizer confusions are repaired; an invoice whose amount still cannot be confirmed stays unreadable and sends the case to **Needs human review**. OCR text for standalone screenshots stays on the file record so later re-extraction does not need to run OCR again.

<a id="understand-the-implementation"></a>
## Understand the implementation

`src/domain.ts` owns case, invoice, standard, finding, and run types plus fact resolution and standard-note parsing. `src/host/extract.ts` reads XLSX with ExcelJS and PDF text with `pdfjs-dist`; it parses staff rows by recognized headers, fills merged department values, and keeps evidence coordinates. `src/host/engine.ts` owns canonical JSON, SHA-256 digests, fixed rules, and conclusions. `src/host/store.ts` owns atomic `state.json`, content-addressed blobs, extraction orchestration, and immutable runs. `src/host/api.ts` exposes owner-only routes below `/api/travel-audit`; `src/host/tools.ts` registers `travel_audit`. `src/host/workspace.ts` owns the selected directory, classified attachment mirrors, original-path lookup, and Excel summary; `src/evidence.ts` maps finding evidence to its actual file. `src/client/travel/` contains the workbench page, facts form, materials/invoice table, and results panel; `src/client/locales.ts` owns bilingual UI copy.

- [Source](src/client/travel/TravelWorkbenchPage.tsx)
- [Deterministic engine](src/host/engine.ts)
- [Workbook/PDF extractor](src/host/extract.ts)
- [Host store](src/host/store.ts)
- [Host API](src/host/api.ts)
- [Workspace export and summary](src/host/workspace.ts)
- [Evidence matching](src/evidence.ts)
- [Tests](tests/)

<a id="further-exploration"></a>
## Further Exploration

- [CAD door quotation workbench](../ui-cad-quotation/README.md) — the sibling persistent deterministic workbench.
- [Client slots](../../../docs/subsystems/slots.md) — keyed main pages and sidebar entries.
- [Task interface](../ui-schedule/README.md) — another full-page sidebar workbench.

<a id="model-experience"></a>
## Model Experience

### Tool schemas and results

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-client-ui-travel-audit) records the exact `travel_audit` schema. The Host registers one `travel_audit` tool with these actions: `list_cases`, `create_case`, `import_directory`, `set_standard`, `get_case`, `run_audit`, `list_runs`, and `get_run`. `get_case` returns parsed claim facts, invoices, manual state, and the matched standard row. `run_audit` returns the complete immutable run, including findings, evidence, and digests. `list_runs` returns bounded summaries. Raw attachment bytes and PDF text are never inserted into tool results.

#### Token effect

The fixed tool schema consumes request tokens. A full run result grows with the number of findings, invoices, and standard notes; `list_cases` and `list_runs` stay compact. Calling the tool is the only way workbench data enters a model request.

#### KV Cache effect

Tool availability and schema stay unchanged while the plugin is enabled. Tool calls and results append ordinary conversation history; importing files or editing facts does not change the system prompt.

## Known Limitations and Deferred Work

- **Connector and queue coverage is bounded** — a run is user-triggered: loading the page performs no DingTalk request or audit, and no timer polls while the page sits open. Each run covers 30 days and at most 20 approvals per DingTalk app per connector, with a 30-second in-memory cache. Batch progress and result cards live in the Host process and are lost on restart; the workspace copies and Excel summary persist. Imported approval facts do not include approval kilometres, which stay reviewer-entered; DingTalk photo-field URLs are not downloaded, and attachment archives use the local `tar` executable.
- **Workspace export is a one-way copy** — the selected absolute path is stored in `$DSH_HOME/travel-audit/workspace.json`. Runs overwrite same-named mirrored files and the summary workbook; deleting a case or changing its attachments does not remove old mirrored files. Changing the directory takes effect on the next run. There is no filesystem watcher, conflict resolution, or remote-workspace support.
- **Attendance is reference information** — XiaoBu sync stores only punched days and missing dates on the case for display. Attendance is excluded from effective audit facts, input digests and findings; leave or business-trip exemptions and city matching are not evaluated.
- **Deterministic extraction is bounded** — Text-layer PDFs and text-layer reimbursement workbooks exported to PDF use direct extraction. On Windows, a short PDF whose text layer cannot yield a usable invoice (including “图片转PDF” or embedded-font failures) is rendered by the bundled LibreOffice at 120 DPI and OCRed; OCR can still misread invoice numbers, dates, or small print, and an amount that cannot be confirmed stays unreadable and sends the case to **Needs human review**. Non-Windows hosts, or unavailable rendering/OCR, skip this fallback; amounts can be transcribed manually.
- **Screenshot OCR depends on Windows** — On Windows, JPG/PNG/WebP standalone screenshots and the PDF pages above use the built-in Chinese OCR; pages with identifiable invoice fields become invoice records with source Screenshot OCR, while payment and approval screenshots are classified as those kinds. Other screenshots remain unclassified, and payment screenshots are never auto-matched to invoices. On other platforms or when OCR is unavailable, images stay listed for manual review.
- **Heuristic claim parsing** — the claim workbook reader relies on recognized headings, date-like detail rows, and summary labels. Unusual layouts can be corrected with manual facts, but a fully novel workbook layout may require parser work.
- **No full travel-policy engine** — city/attendance-day matching, seat-class overages, route/date closure, ticket-level invoice party/tax checks, duplicate payment screenshots, and same-month cumulative limits are not automated. Accommodation caps with city surcharge/shared-room clauses are marked for manual review instead of guessed. The monthly cap checks only this case’s claim.
- **Manual archives and PDF preview** — manual file/folder imports do not extract RAR/ZIP files; originals open in the Host desktop's default application, without an in-app PDF renderer. When no default application is associated with the file type, the browser streamed-copy link is used and can download the file. The operator does not provide document deletion, invoice editing, or run deletion.
- **Local single-user persistence** — one JSON state file and content-addressed blobs are owner-only and assume one local reviewer. There is no multi-user locking, configurable export template, or server-side approval trail.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Work context for maintainers</summary>

`pnpm --filter @deepseek-ai/dsh-client-ui-travel-audit bundle` builds `lib/index.js` and `lib/client.js`. The Host bundle must be rebuilt from regenerated `lib/types` (run `tsc -b packages/client/ui-travel-audit` first) after changing Host source. See the [feasibility and phased path](FEASIBILITY.zh.md).

</details>
