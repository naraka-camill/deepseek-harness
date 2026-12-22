---
description: "Left-sidebar CAD door quotation workbench with persisted cases, DXF/DWG extraction, DWG preview, deterministic pricing workflow, and annotated DXF export."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-cad-quotation

English | [中文](README.zh.md)

## Summary

Adds a global left-sidebar entry and a full-page CAD door quotation workbench. It stores quotation cases on the Host, reads DXF and DWG drawings, previews DWG as SVG, seeds a pending door schedule from visible door labels or door-block extraction with automatic drawing markers, and computes a CNY quote from confirmed doors. A versioned deterministic workflow classifies standard and non-standard doors, applies the price book, records reproducible run digests, and writes a new annotated DXF. The `cad-quotation` Agent preset exposes the CAD tools and skill.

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

The Web composition ([`dsh-web-app`](../../bundle/web-app/README.md)) mounts this package. Its left-sidebar entry **CAD door quotation** opens the keyed main page `cad-quotation`. Create a case, then upload or drop a DXF or DWG drawing. Cases, door lines, settings, and workflow runs live in `$DSH_HOME/cad-quotation/cases.json`. Original bytes are stored by SHA-256 under `sources/`, previews and DXF backing text under `previews/` and `dxf/`, and workflow annotations under `annotations/`. Reloading the app restores the case list, runs, and newest case.

The API is mounted under `/api/cad-quotation` and requires the owner principal. Uploads accept DXF and DWG up to 50 MB. DXF is parsed on the Host; DWG is decoded by LibreDWG WebAssembly (`@mlightcad/libredwg-web`, GPL-3.0), previewed as SVG, and exported to DXF for door extraction and annotation. Each report row becomes a pending door line with its label or block name, nominal width and height when known, quantity, and source layer. Pending lines are excluded from the quote until confirmed; ignored lines remain visible but are excluded. Every line keeps its source, confidence, note, and normalized block insertion or label-point anchors.

Uploading a drawing again preserves reviewed extracted rows with the same type and nominal size, plus manual rows; extraction failure keeps the previous schedule and sets `extractionUnavailable` instead of clearing it. The drawing viewer places numbered markers at normalized INSERT or label points and clusters overlapping badges. It also draws type-only callout columns outside each inferred floor-plan area: every type in a plan shares one label, and every door instance keeps a leader line to its label box. Callout placement uses the rendered preview geometry to prefer blank areas around the plan, trying left, right, top, and bottom with a right-side fallback. Click a marker, callout, or schedule row to select that line. Wheel zoom, −/+ buttons, drag pan, and **Fit to window** transform one fixed-size layer and rasterize after 400 ms without zoom input. DXF has no interactive preview; its header extents or door coordinates supply a viewBox for normalized anchors and annotation. Use **Add blank line** for a door that extraction missed.

### Quote calculation

`computeCadQuote` computes the working quote from confirmed lines only. A line amount is quantity times unit price. Subtotal sums those lines; discount is subtotal times `discountPct / 100`; installation sums quantity times `installationPerDoor`; taxable is `max(0, subtotal - discount) + installation`; tax is taxable times `taxRatePct / 100`; total is taxable plus tax. Currency is CNY. The summary counts pending, confirmed, ignored, and unpriced confirmed lines. **Export CSV** writes confirmed lines and the header in UTF-8.

### Deterministic quotation workflow

The **Deterministic quotation workflow** panel sends a natural-language instruction for the active case and shows the latest run, each priced line, issues, five recorded step digests, totals, and an annotated DXF download. `compileCadWorkflowInstruction` accepts only bounded controls: confirm/no-confirm, annotate/no-annotate, `taxRatePct`, `discountPct`, and `installationPerDoor`; it never chooses steps or changes data. When annotation is enabled, the DXF gets the preview's type-only callout columns, one leader LINE per door anchor, callout box outlines, and the quote summary on layer `CAD-QUOTATION`; original entities are unchanged. The fixed `cad.quote` v1 pipeline is `snapshot → classify → price → annotate → commit`.

`cad.quote` reads the case once, sorts doors and priced lines by business fields, and hashes canonical JSON with SHA-256. Timestamps, random ids, filenames, and wording are excluded from the business digests. Equivalent fresh inputs with the same price book and options produce the same `inputDigest` and `outputDigest`; repeating a run on the same case produces the same `outputDigest`. Each run records `priceBookDigest`, options, status, lines, totals, issues, annotation facts, and `workflowVersion`/`rulesVersion`; runs are immutable.

### Price book and recognition rules

`src/pricing.ts` owns the CNY price book. An exact type + width + height match is priced as **standard** from its standard item. Every other door with known width and height is **non-standard** and uses `max(minPrice, ceil((basePrice + widthM * heightM * areaRatePerM2) / roundingUnit) * roundingUnit)`. Missing or non-positive dimensions produce a review issue and never a guessed price. The bundled `demo-2026.1` book (M0921, M1021, M1521, FM1021 plus a non-standard rule) is a demonstration, not factory-confirmed pricing.

Door blocks are model-space `INSERT` entities whose block name contains `门` or `door`, or starts with `M`, `FM`, `JM`, `DM`, `TLM`, `BYM`, `SM`, or `DK` followed by an optional separator and a digit. Paper-space `INSERT` entities (group 67 = 1) are ignored. Names such as `M0921` supply a nominal 900 × 2100 mm size; `900x2100` and three- or four-digit widths are also read. Door-block `ATTRIB` values tagged `W`, `WIDTH`, `宽`, `宽度`, `洞口宽`, `洞口宽度` (and matching height tags) override the name-derived value; `cm`/`m` suffixes and the drawing unit from `$INSUNITS` convert bare values to millimetres. Unknown or unitless drawings use millimetres; missing sizes are reported rather than guessed.

Visible model-space `TEXT` and `MTEXT` labels also supply door rows. A label must match a door code with four digits, optionally followed or preceded by a fire grade: for example `FM1034` is 1000 × 3400 mm, `FM1523乙` is 1500 × 2300 mm, and `FM乙1023` is 1000 × 2300 mm. Supported prefixes are `MLC`, `TLM`, `BYM`, `FM`, `LM`, `YM`, `JM`, `DM`, `SM`, `DK`, and `M`; the two digit pairs encode width and height in 100 mm steps. Labels outside the header `$EXTMIN`/`$EXTMAX` range are ignored so schedule tables outside the plan are not counted, generated `CAD-QUOTATION` callouts are ignored when reading labels, and co-located duplicate labels are counted once. When at least one visible door label exists, label rows supply the schedule and block-derived rows are not added, avoiding double counts from generic door-library blocks. Labels do not supply a description or price.

### CAD specialist preset

The Web bundle registers the `cad-quotation` Agent preset named **CAD 解析与预览**. It has a CAD-only persona, a tool registry that exposes only `cad_quotation`, `cad_quote_workflow`, and `skill`, a CAD skill provider rooted at this package, and compaction. `cad_quotation` covers `list_cases`, `create_case`, `import_drawing`, `get_case`, `add_manual_door`, `update_door`, `delete_door`, `set_door_status`, and `update_quote_settings`. `cad_quote_workflow` covers `run`, `list_runs`, and `get_run`; the Agent passes an instruction plus optional typed overrides and receives the immutable run record. The workbench and both tools read and write the same store over the host API, or directly in-process for tools.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`src/domain.ts` owns case, drawing, door-line, quote-setting, and quote-summary records plus the pure quote calculation. `src/callout-layout.ts` groups door anchors into inferred floor-plan clusters, samples preview occupancy, and computes external type-only label columns and leaders. `src/pricing.ts` owns the versioned price book and standard/non-standard pricing. `src/workflow.ts` owns run types and the bounded instruction compiler. `src/host/workflow-engine.ts` owns canonical JSON, digests, the five-node deterministic pipeline, and atomic commit; `src/host/annotate-dxf.ts` inserts callout TEXT, LINE, and box entities before ENDSEC without changing original entities. `src/host/store.ts` writes cases.json, content-addressed source/preview/DXF files, workflow runs, and annotations with atomic replacement and rollback on failure. `src/host/api.ts` adds `POST /api/cad-quotation/cases/:id/workflow`, `GET /api/cad-quotation/cases/:id/workflows`, `GET /api/cad-quotation/workflows/:runId`, and its `/annotation` download beside the existing owner-only case, upload, review, and settings routes. `src/host/importer` logic (inside api and tools) persists raw bytes, decoded/exported DXF text, and the viewBox; `src/host/dwg-reader.ts` returns the SVG plus exported DXF text. `src/host/tools.ts` registers `cad_quotation` and `cad_quote_workflow`; `src/host/dxf-extents.ts` provides header and door-coordinate viewBoxes. `src/client/cad/CadCalloutOverlay.tsx` renders preview callouts, `src/client/cad/CadWorkflowPanel.tsx` renders the workflow panel, and `src/client/cad/cad-api.ts` carries the typed client calls. The CAD preset lives at `packages/bundle/web-app/presets/cad-quotation.patch.yml`; its skill is `skills/cad-quotation/SKILL.md`.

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

- [Client slots](../../../docs/subsystems/slots.md) — sidebar list and keyed main page registration.
- [Agent preset registry](../../../packages/preset/agent-preset-registry/README.md) — how preset compositions are declared and audited.
- [Task interface](../ui-schedule/README.md) — the sibling full-page sidebar panel.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schemas and results

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-client-ui-cad-quotation) documents the Host-registered `cad_quotation` and `cad_quote_workflow` tools. `cad_quotation` reads and edits the same cases as the workbench: list/create cases, import a local DXF/DWG path, read a case, add/update/delete/status a door, and update quote settings. `cad_quote_workflow` runs or reads the deterministic quotation pipeline and returns JSON text with run ids, status, steps, lines, totals, issues, digests, and annotation availability without preview SVG bytes. The CAD preset adds a CAD-only persona and a skill provider; no automatic messages are added. Workbench reads and edits enter a model request only when a tool is called.

#### Token effect

The fixed tool schemas contribute request tokens. Each call adds its arguments and a JSON result; `get_case` and a full workflow run grow with the door schedule, while `list_cases` and `list_runs` are summaries. `cad_quote_workflow` returns one full run for `run`/`get_run`; `list_runs` caps at 20 summaries.

#### KV Cache effect

The schema remains stable while tool availability is unchanged. Calls append ordinary tool call and result history; enabling or disabling a tool or selecting another preset changes the schema prefix. Stored quote edits and workflow runs do not alter the system prompt.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Demonstration price book** — the bundled `demo-2026.1` standard entries and non-standard constants are illustrative. There is no factory price-book import UI or approval workflow; replace the price book before production quoting.
- **Block-or-label recognition only** — automatic lines come from door-named model-space INSERT blocks and their ATTRIB values, or visible TEXT/MTEXT door-code labels inside the drawing extents. Explicit door labels take precedence over block-derived rows. Recognised labels require four numeric digits; tag-only labels, non-standard code formats, doors drawn without a recognised label or door-named block, nested block definitions, MINSERT, dynamic/anonymous blocks, and frame-member geometry are not recognized. Drawing markers are insertion or label points, not measured door bounds.
- **Heuristic callout placement** — floor-plan areas are inferred from clusters of nearby door anchors, not from title blocks or drawing frames. Label placement uses sampled preview geometry when a DWG preview exists; DXF-only drawings have no preview occupancy and use simpler spacing. Dense multi-plan sheets can still place a column near drawing detail, and callouts show the type only. If no collision-free position is found, a column falls back to the right side so every clustered door still has a label.
- **Heuristic dimensions and units** — block-name and label codes assume millimetres; unknown or unitless drawings also use millimetres. Bare ATTRIB values use `$INSUNITS` when it is mm/cm/m/in/ft. Check nominal values against the drawing before pricing.
- **DXF has no interactive preview** — DXF uploads get a computed viewBox and anchors for annotation, but only DWG shows the interactive SVG viewer. DWG annotation uses the DXF exported by LibreDWG; if that export fails, the workflow reports `dxf-unavailable` and does not modify the DWG.
- **Determinism scope** — business digests are stable for the same drawing data, price book, and compiled options; ids, timestamps, and annotation filenames vary. The local natural-language compiler recognizes only documented keywords and numbers. Agents may pass typed overrides, but no caller can choose graph nodes or rules. There is no cross-process execution lock or immutable issued-quote approval.
- **Local single-owner persistence** — cases and runs live in one JSON file under the DSH home with owner-only HTTP access. There is no multi-tenant, role-based, shared, or concurrent-writer support; writes assume one user editing one case. Uploaded assets are content-addressed and retained when a case is deleted.
- **Synchronous upload parsing and WASM** — the WASM module loads on the first DWG read, and reads are serialized through one shared filesystem. Host parsing is synchronous per upload and large files can block the request. High-zoom rasterization can also use significant memory.
- **No retention or history UI** — original bytes, DXF backing text, previews, and annotation files accumulate under the CAD data directory; runs are immutable but there is no pruning or compare UI.
- **Third-party license** — `@mlightcad/libredwg-web` is GPL-3.0; review distribution obligations before shipping the packaged app.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
