# Changelog

All notable changes to this extension are documented here.

## [1.4.20]

### Fixed
- Hardened the HDF5 reader against datasets whose dtype is undefined (this
  caused the double-click "Cannot read properties of undefined (reading
  'startsWith')" failure). Preview failures now also log the full stack to
  the MESA HDF5 Viewer output channel.

## [1.4.19]

### Fixed
- The "unable to resolve nonexistent file" error on single-click: cleanup
  now never deletes a just-written preview before its tab has been observed
  open, and a failed open removes its own temp file cleanly.

## [1.4.18]

### Fixed
- The preview now opens as its own permanent tab (not a preview-mode tab),
  so it can't be replaced/swapped when opening with a single click. The raw
  `.h5` tab is closed slightly after the preview is in place.

## [1.4.17]

### Changed
- Removed the "building table preview…" popup — the preview is generated
  instantly when you open a `.h5`.
- If anything fails while generating or opening the preview, a warning now
  shows the exact error (also logged to the MESA HDF5 Viewer output channel),
  instead of silently doing nothing.

## [1.4.16]

### Changed
- Startup cleanup now removes **all** leftover preview files (old and new
  style) that are not currently open — no more 24-hour wait for old files to
  disappear.

## [1.4.15]

### Fixed
- Preview temp files are now reliably deleted: besides normal tab closes, the
  extension also prunes previews whose tab was replaced (VS Code's preview
  tab reuse fires no close event), and startup cleanup now also removes legacy
  `mesa-preview-*.txt` files left by older versions.

## [1.4.14]

### Fixed
- Re-opening a `.h5` file after closing its preview now regenerates the
  preview again (the "already previewed" guard is cleared when the preview
  tab closes).

## [1.4.13]

### Changed
- The preview tab now shows the **original file name** (e.g. `history.h5`) as
  its title — the preview content is still read-only.
- Preview temp files are **deleted automatically when their tab closes**,
  and leftover preview files older than a day are cleaned up on startup.

## [1.4.12]

### Changed
- `.h5` files now use the new **logs icon** (`icons/logs-icon.png`) in the
  explorer instead of the columns icon.

## [1.4.11]

### Fixed
- Auto-preview now also fires when VS Code refuses to open a `.h5` as text
  (the "binary or unsupported text encoding" error): the extension watches
  the tab system directly and replaces any `.h5` tab with the read-only table
  preview. The extension also activates on startup so this always works.

## [1.4.10]

### Changed
- `.h5` files are now registered as a language, so opening one with the
  extension active **automatically opens its table preview** (the raw binary
  tab closes). The preview is opened **read-only** — edits are not enabled.

## [1.4.9]

### Fixed
- Decimal alignment is restored for columns that mix plain and scientific
  values. Scientific mantissas are now zero-filled to the column's fraction
  width so the exponent stays glued to its digits **and** every decimal point
  lines up.

## [1.4.8]

### Fixed
- Scientific-notation exponents are now printed directly after their mantissa
  (no gap), so `e-9` can't be mistaken for belonging to the next column
  (e.g. `rho … entropy`).

## [1.4.7]

### Fixed
- Table alignment no longer breaks on long numbers: removed the narrow width
  caps that let oversized cells push columns out of line (e.g.
  `log_dr_div_cs`, `log_cell_collapse_time` in profiles).
- Scientific-notation values (e.g. `-4.457491144e+48`) now participate in the
  decimal alignment — mantissa decimals line up, exponents align too.
- Integers in decimal columns now leave a blank where the dot would be (an
  extra space), so their digits line up exactly with the integer part of
  decimal values.

## [1.4.6]

### Changed
- Column titles in the table preview are now centered over their columns.
- Integers in decimal columns no longer show a trailing dot — they align by
  the implied decimal point (spaces fill the fraction width).

## [1.4.5]

### Changed
- In columns that have decimals, integer values are now aligned as if their
  decimal point sits after the last digit (e.g. `5` lines up under `5.2596`
  as `5.`), so every decimal point in a column lines up. Purely-integer
  columns are left clean.

## [1.4.4]

### Changed
- Column titles in the table preview are now left-aligned (values stay
  decimal-aligned on the right).

## [1.4.3]

### Changed
- Table preview numbers are now aligned on the decimal point: within each
  column, decimal points and fraction digits line up across rows.

## [1.4.2]

### Changed
- Removed the `#` row-number column from the table preview — the table now
  shows only the MESA columns.

## [1.4.1]

### Changed
- Opening a `.h5` file now **automatically shows its table preview** and
  closes the raw binary tab — enter the file, see the table.
- Table preview is now **aligned fixed-width** (each column's title and
  values line up, with a row-number column) — much easier to read.
- Removed the "Preview .h5 Structure" command (users found it confusing).

## [1.4.0]

### Changed
- Removed the webview-based HDF5 viewer (custom editor) — it proved fragile
  and could get stuck on "Loading…". The `.h5` experience is now **plain
  text only** — simple and reliable:
  - **Preview .h5 as Table (TSV)**: opens the MESA `data` dataset as a
    tab-separated table (<50k rows preview) in a normal editor tab.
  - **Preview .h5 Structure**: opens a text outline of groups, datasets
    (shape/type) and attributes.
  - Both are available from the `.h5` file's context menu, the editor title
    bar, and the command palette.

## [1.3.3]

### Added
- **Preview .h5 as Table (TSV)** command: reads the MESA `data` dataset and
  opens it as a plain tab-separated table in a normal editor tab. This
  bypasses the webview viewer entirely — it cannot get stuck on "Loading…".
  Preview caps at 50,000 rows (full file on disk is unaffected).

## [1.3.2]

### Fixed
- HDF5 viewer could stay stuck on "Loading HDF5 file…" forever: the file
  structure was sent once, immediately after opening, so a webview that was
  still booting (or a dropped first message) missed it permanently.
  The viewer now uses a robust handshake — the webview keeps re-announcing
  itself until it receives the structure, and the extension re-sends it on
  every announcement. The loading state can no longer get stuck.

## [1.3.1]

### Fixed
- HDF5 viewer no longer waits for the webview's `ready` signal before showing
  the file structure — the view could stay blank if the webview script hit an
  error early. The structure is now pushed as soon as the file is opened.
- Added a **MESA HDF5 Viewer** output channel (View → Output → MESA HDF5
  Viewer) that logs open/read errors and webview errors, to make issues easy
  to diagnose.
- Added **Open in MESA HDF5 Viewer** actions to the editor title bar and the
  explorer context menu for `.h5` files.

## [1.3.0]

### Added
- **HDF5 Table Viewer**: `.h5` files (MESA `history.h5` / `profile*.h5`
  LOGS, or any HDF5 file) now open in a read-only custom editor with:
  - an explorable object tree (expandable/collapsible groups, datasets with
    shape/type info, and attributes),
  - a spreadsheet-like table of the selected dataset: named columns for MESA
    logs (with int/float markers), pagination for huge datasets, column
    sorting and row filtering (full datasets only), and click-to-inspect cell
    values,
  - MESA log detection (badge + column names from `column_names`).
- Command **MESA Inlist: Open in MESA HDF5 Viewer** (also available from the
  editor title bar of any `.h5` file).
- Vendored h5wasm (WASM HDF5 reader) — no native dependencies, works offline.

## [1.2.4]

### Changed
- Column icon recolored to a nice blue.

## [1.2.3]

### Changed
- Column icon: removed the white background (now transparent).

## [1.2.2]

### Fixed
- Columns autocomplete stopping after the first use: removed custom word
  detection that could go stale, and let VS Code filter suggestions natively.
- Guarded completion/validation against exceptions so a bad edit can't silently
  break the extension.

## [1.2.1]

### Fixed
- Columns files now activate the extension (missing `onLanguage:mesa-columns`
  activation event), so autocomplete, hover and validation work there.
- Column/extension icons shifted slightly right.

## [1.2.0]

### Added
- Support for `history_columns.list` / `profile_columns.list` files: syntax
  highlighting, red-marking of unknown columns, completion and hover docs.
- Recognition of prefix-based columns (`center_h1`, `raw_rate_*`, `bc_*`, …)
  and `add_*` / `include` directives.

## [1.1.0]

### Added
- Custom file icon (gold star on navy) shown for inlist files in the explorer and tabs.
- Cross-section config autocomplete: control names (`MLT_option`, `stop_*`, `max_*`, …) are suggested across all namelist sections, tagged with their owning section.
- Trigger characters (`=`, `&`, `'`, `"`, `.`) so value completion appears automatically.
- Namelist-section completion after `&`.
- Value completion: documented string options, logicals, and the control's default value.

## [1.0.0]

### Added
- Syntax highlighting for MESA inlist files (namelist sections, control names, values, comments).
- Validation ("semi-compiler"): red-marking of unknown controls, wrong-section controls, and wrong value types; type + enum-value checking.
- Hover documentation (type, default, options, MESA docs).
- Control database generated from MESA 26.4.1 (7,263 controls across 12 namelists).
- Runtime re-parser to target any MESA version via `mesaInlist.mesaDir`.

