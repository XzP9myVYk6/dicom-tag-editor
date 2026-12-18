# DICOM Tag Editor

**Live Web App:** [https://dcm.tyty.uk/](https://dcm.tyty.uk/)

A **100% browser-local, Zero-Build, Zero-Upload** DICOM Tag Editor, Metadata Viewer, Side-by-Side Diff Tool, and Pixel Previewer.  
All parsing, editing, VR validation, multi-file comparison, anonymization, pixel rendering, and byte-preserving file saving run entirely inside your browser memory — no medical images or patient data ever leave your machine.

> [!CAUTION]
> ### Disclaimer & Legal Notice
> 1. **Not for Clinical or Diagnostic Use:** This software is provided strictly for development, research, educational, and metadata inspection purposes. It is **not** a certified medical device and must not be used for clinical diagnosis or patient treatment decisions.
> 2. **De-identification Limitations:** The built-in anonymization preset assists with replacing common standard tags and stripping private tags, but it does **not** remove burned-in text inside pixel data (*Burned-in Annotation*) and may not cover all vendor-specific or nested attributes. Users are solely responsible for verifying full compliance with HIPAA, GDPR, or local data privacy regulations before sharing or publishing files.
> 3. **Provided "AS IS" — Backup Originals:** All processing happens locally in your browser with zero server transmission. This software is provided "AS IS" without warranty of any kind. Always keep a backup of your original DICOM files before editing or overwriting.

---

## Key Features

- **Full NEMA PS3.6 Standard Dictionary (`5,041+` Tags & `187+` SOP Class UIDs)**
  - Complete standard DICOM tag lookup including Group `0040` (**MPPS** / Modality Worklist) tags and standard SOP Class / Transfer Syntax UID names
  - Quick preset chips for common coded tags (`SpecificCharacterSet`, `PerformedProcedureStepStatus`, etc.)
- **Hierarchical Tag Tree (`File Meta 0002` + `Main Dataset` + Nested `SQ`) & PHI Detection**
  - Real-time search by tag `(GGGG,EEEE)`, keyword, VR, or value, plus quick filter chips (`Modified`, `Errors`, **`PHI`**, `SQ`, `Private`, `Meta`)
  - Automatic PS3.15 Annex E **PHI badge** indicators on sensitive tags in both the Tree and Inspector
  - Drag-to-resize columns (`Tag`, `Keyword / Name`, `VR`, `VM`, `Len`, `Value`) with persistent column widths
  - Color-coded edit states (`Modified`, `Added`, `Pending Delete`, `VR Error`), right-click context menu, full keyboard navigation (`↑↓`, `←→`, `PageUp/PageDown`, `Home/End`), and double-click / `F2` inline editing
- **Inline Structured Report (`SR`) Reader**
  - Automatically unlocks an **`SR`** view mode (`Tree | Pixel | SR | Raw | Compare`) whenever a DICOM Structured Report (`(0040,A730) ContentSequence`) is opened
  - Decodes all SR Value Types (`CONTAINER`, `TEXT`, `CODE`, `NUM` + measurement units, `PNAME`, `DATE`/`TIME`/`DATETIME`, `UIDREF`, `IMAGE`/`COMPOSITE`, `SCOORD`/`TCOORD`) with live search, Markdown copy/export (`.md`), and 1-click jump to the source tag in `Tree` view
- **Upgraded Anonymizer, DICOM QA Check & Command Palette (`Ctrl+K`)**
  - **Partial De-identification Profiles (`Basic` / `Extended` / `Teaching`, PS3.15-based):** One-click presets applied recursively inside nested sequences, UTC day-offset **Date Shifting** (`DA`/`DT`), `(0012,0063) DeidentificationMethod`, Private tag stripping, consistent UID remapping across all open files (DICOM-defined `1.2.840.10008.*` UIDs preserved), zeroed Part 10 preamble with identifying File Meta removed on export, and live impact preview. These presets do **not** claim full PS3.15 Basic Profile or HIPAA Safe Harbor compliance
  - **DICOM QA Check (`Edit ▾`):** High-signal conformance check for VR errors, Part 10 Meta↔Main UID consistency, non-ASCII charset mismatch, pixel geometry/bit-depth rules, SR flags, and remaining PHI count
  - **Command Palette (`Ctrl+K`):** Quickly execute any action or jump directly to any tag in the active DICOM file
  - **Direct `.dcm.gz` Open:** Transparently decompresses gzip-compressed DICOM files right in the browser
- **Right-Side Tag Inspector & Raw Hex Debugger**
  - Displays **DICOM PS3.5 VR specifications** (category, max/fixed length, even padding byte, VM allowance, format guide) with live validation
  - Structured **`PN` (Person Name)** component editor (`Alphabetic` / `Ideographic` groups), multi-value (`VM > 1`) list editor, `DA`/`TM` quick date/time helpers, one-click standard `2.25.*` UID generator, and automatic `ISO_IR 192` (UTF-8) charset helper
  - **Character Set (`SpecificCharacterSet`) Saving Scope:** Supports writing default ASCII, Latin-1 (`ISO_IR 100`), and UTF-8 (`ISO_IR 192`) encodings; editing non-ASCII text in other legacy character sets (such as `ISO 2022 IR 149`) requires switching `(0008,0005) SpecificCharacterSet` to UTF-8 (`ISO_IR 192`) first
  - **Files Without a Declared Character Set:** Non-ASCII text in files that omit `(0008,0005)` is shown through a guess (Auto: strict UTF-8, then strict EUC-KR; or a fixed EUC-KR / Latin-1 / no-guess setting in Settings). Guessed values keep their original bytes on save until you choose **Convert to UTF-8** in the Inspector or QA check, which sets `ISO_IR 192` and re-encodes them in one undo step
  - Expandable **`Raw Bytes (Hex)`** dump on every tag to inspect character encodings and padding bytes
- **VS Code-Style Multi-File Tabs & Collapsible Explorer**
  - Open multiple `.dcm` files or **drag & drop an entire directory** (with lazy parsing and independent per-file Undo/Redo stacks)
  - **Top File Tab Bar:** Middle-truncated DICOM UID filenames (`1.2.840…0001.dcm`), unsaved dots, mouse-wheel horizontal scroll, drag-to-reorder tabs, right-click tab menu (`Compare with Active`, `Close Others`, `Close to the Right`), and middle-click / `Alt+W` close
  - **Collapsible `Open Files` Sidebar & Unified Topbar Menus:** Keep collapsed for maximum workspace width, or expand for bulk series navigation with right-click file actions (`Compare`, `Assign A/B`, `Copy Filename`, `Save File As`, `Close Others/Below`) and `Close All`; access **Add Tag / Batch Edit / Anonymize** under `Edit ▾` and **Overwrite / Save As / Save All to Folder / Save All as ZIP** under `Save | ▾`
- **WinMerge-Style Inline Side-by-Side Compare**
  - Inline split workspace (`File A | Draggable Resizer | File B`) with 4 content-sized columns (`Tag | Keyword | VR | Value`)
  - Structured DICOM order (`File Meta 0002` → `Main Dataset` → nested `SQ` children), synchronized scroll/hover/selection, keyboard navigation (`↑↓`, `PageUp/PageDown`, `Home/End`), `Show differences only`, search, Prev/Next diff stepper, and compact diff stat chips
  - Assign File A / B via top dropdowns OR by dragging files directly from the top tab bar or `Open Files` sidebar
- **Inline Raw View (`dcmdump` · DICOM JSON · Binary Hex) + Error Diagnostics**
  - Switch seamlessly across **`Tree | Pixel | SR | Raw | Compare`** view modes right from the topbar (`Pixel` and `SR` appear when applicable)
  - Inspect, search, copy, or export the live dataset as DCMTK `dcmdump` text, PS3.18 DICOM JSON model (`InlineBinary`, PN component groups), or paginated **Binary Hex dump** with quick jumps (`0x0000 Preamble`, `0x0080 DICM`, `Main`, `PixelData`)
  - Built-in **File Open Error Diagnostics** modal inspecting Part 10 `DICM` header, detected non-DICOM signatures, failure offset, and hex preview
- **Collapsible Pixel Preview Dock & Full-Pane `Pixel` View Mode**
  - Switch to full-pane **`Pixel`** mode from the topbar (`Tree | Pixel | SR | Raw | Compare`) or expand directly from the dock header to inspect high-res slices and burned-in PHI text
  - Supports uncompressed Grayscale (8/16-bit signed/unsigned, `MONOCHROME1/2`, Rescale Slope/Intercept), RGB, `YBR_FULL`, `YBR_FULL_422`, **RLE Lossless**, **JPEG Lossless (`.57` / `.70`)**, **JPEG Baseline**, **JPEG 2000**, **JPEG-LS** and **HTJ2K** (lazily loaded WebAssembly decoders from OpenJPEG, CharLS and OpenJPH), **DICOM Overlay planes (`60xx,3000` & embedded bit-planes)**, multi-frame stepping, and 1-click **PNG export**
  - Interactive mouse/touch drag Window Center/Width (`WC/WW`), CT presets (`Brain`, `Soft`, `Lung`, `Bone`), wheel zoom, `Shift+Drag` pan, Invert, and live cursor `(X, Y)` + pixel/HU readout
- **Dual UI Styles (`Modern` / `Raw`), Bilingual UI & Mobile Support**
  - Instant **English (`EN`) / Korean (`KO`)**, **Dark / Light** theme, and **Modern / Raw (terminal wireframe)** UI switching via Settings (`⚙`)
  - Dedicated mobile bottom tab navigation (`Files` / `Tags` / `Inspect` / `Pixel`) and 2-row card layout on narrow screens
  - Follows the OS light/dark preference until you pick a theme; resizable side pane (drag, touch, or arrow keys) that remembers its width
- **Large Files Stay Responsive**
  - The tag tree renders only the rows in view once it passes 400 rows, so expanding a 27,000-tag multi-frame functional groups sequence stays instant
  - Command palette and QA jumps expand only the target tag's ancestors
- **No Third-Party Requests**
  - Fonts (Pretendard, JetBrains Mono) and codecs are self-hosted under `vendor/` (see [vendor/README.md](./vendor/README.md)), and a Content-Security-Policy restricts the page to its own origin
- **Installable Desktop / Offline App (PWA)**
  - Install as a standalone desktop app from Chrome / Edge with offline Service Worker caching
  - Registers OS **`.dcm` / `.dicom` / `.dcm.gz` file handler** (`launchQueue`) so you can open DICOM files directly from File Explorer with direct `Ctrl+S` overwrite support

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl + O` | Open local DICOM file(s) |
| `Alt + W` | Close active file tab or Compare view |
| `Ctrl + S` / `Ctrl + Shift + S` | Save (direct overwrite if supported) / Save As |
| `Ctrl + F` | Focus tag search (Tree or Compare view) |
| `Ctrl + Z` / `Ctrl + Y` | Undo / Redo (per-file stack) |
| `↑` `↓` / `PageUp` `PageDown` / `Home` `End` | Navigate tags in Tree or Compare view |
| `←` `→` | Collapse / Expand sequence nodes |
| `F2` / Double-click | Inline edit selected tag value |
| `Delete` | Toggle pending delete on selected tag |
| `Ctrl + K` | Open Command Palette (actions & tag jump) |
| `Ctrl + ,` | Open / toggle Settings |
| `Esc` | Close modal or exit Compare view |

---

## Project Structure

- `src/dicom/` — DOM-free DICOM core: Part 10/raw parser, byte-preserving writer with serialization landmarks, `DicomDocumentSession` (edits, undo/redo, save baseline), PS3.6 dictionary & VR specs, character set codec, de-identification/anonymizer, tag query & tree projection (`tagQuery.js`), QA checker, Structured Report parser, `dcmdump`/DICOM JSON formatters, pixel decoder/renderer, and `PixelViewportSession`.
- `src/state/` — Workspace state store (`store.js`) and command/view-mode controller (`workspaceController.js`) managing open document sessions, active selection, view modes, shortcuts, and batch workflows.
- `src/io/` — Local file I/O (`fileIo.js`) and platform adapter seam (`platformIo.js`) for file open, `.dcm.gz` decompression, direct overwrite, Save As, folder save, and ZIP export.
- `src/ui/` — Vanilla ES module UI views (`treeView.js`, `inspector.js`, `pixelPanel.js`, `srView.js`, `rawView.js`, `compareView.js`, `fileTabs.js`, `fileList.js`, `modals.js`, `notices.js`, `popupMenu.js`).
- `src/utils/` — Shared UI helpers (`uiHelpers.js`) and ZIP archive writer (`zipWriter.js`).
- `src/main.js`, `src/i18n.js`, `src/styles.css`, `sw.js` — App bootstrap, EN/KO localization, dual-style CSS, and offline PWA Service Worker.
- `index.html`, `ko/index.html`, `scripts/build-pages.mjs` — Static English (`/`) and Korean (`/ko/`) landing pages with bidirectional `hreflang` and localized metadata/JSON-LD, kept in sync by `node scripts/build-pages.mjs`.
- `vendor/` — Self-hosted fonts and decode-only WebAssembly codecs, with versions and licenses in `vendor/README.md`.
- `tests/` — Node.js `node:test` suites covering DICOM core, regressions, anonymizer, tag query/projection, pixel viewport session, WebAssembly codecs, workspace controller, file I/O, UI/store state, and PWA/docs/architecture guards.
- `e2e/` — Playwright browser tests for layout, large-tree virtualization, CSP/fonts, and codec previews.

---

## Running Locally & Testing

No build step is required.

- **Windows:** Double-click `run_local.bat`
- **Terminal (any OS):**
  ```bash
  python -m http.server 8080
  ```
  Then open `http://localhost:8080` in your browser.
- **Automated Regression Tests (Node.js 22+):**
  ```bash
  node --test tests/*.test.mjs
  ```
  Runs all 10 test suites under `tests/` (`dicom-core`, `dicom-regressions`, `anonymizer`, `tag-query`, `pixel-session`, `wasm-codecs`, `workspace-controller`, `file-io`, `ui-state`, and `pwa-docs-dcmdump`). No `npm install` is needed for these.
- **Typecheck and Browser Tests (dev tooling only, the app itself has no dependencies):**
  ```bash
  npm ci
  npm run typecheck                         # tsc checkJs over src/dicom, src/io, src/state, src/utils
  npx playwright install chromium
  npm run test:e2e                          # Playwright, serves the repo on 127.0.0.1:4173
  ```
- **Domain Glossary:** See [GLOSSARY.md](./GLOSSARY.md) for the canonical domain terminology used across the editor.

## Deployment (GitHub Pages)

1. Push to the `main` branch — `.github/workflows/deploy.yml` verifies `index.html` and `ko/index.html` via `node scripts/build-pages.mjs --check`, runs the Node 22 regression test suite and the typecheck, applies commit-hash cache busting across `index.html`, `ko/index.html`, `src/`, and `sw.js`, updates `sitemap.xml` and JSON-LD `dateModified`, runs the Playwright tests against that built artifact, and deploys to GitHub Pages.
2. In your repository **Settings → Pages → Build and deployment → Source**, select **GitHub Actions**.
3. To use a custom domain (e.g., `dcm.tyty.uk`), configure a DNS `CNAME` record pointing to `<username>.github.io` and set the domain under **Settings → Pages → Custom domain**.

## License

Released under the [MIT License](./LICENSE).
