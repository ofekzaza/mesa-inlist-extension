/**
 * Dead-simple text preview for `.h5` MESA logs.
 *
 * Renders the MESA `data` dataset as an aligned, fixed-width table (each
 * column's title and values line up) and opens it in a normal editor tab.
 * The preview file lives in /tmp/mesa-previews/, named exactly like the
 * original file (so the tab title matches), and is deleted when its tab
 * closes.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { H5Reader } from './reader';
import { diag } from './diag';

/** Hard cap on previewed rows (the full file stays untouched). */
const MAX_PREVIEW_ROWS = 10_000;
const CHUNK = 2_000;

/**
 * Where preview files live. Each preview gets its own subfolder named after
 * the original basename, so the editor tab title matches the original file
 * (e.g. `history.h5`) and cleanup can find them easily.
 */
export const PREVIEW_ROOT = path.join(os.tmpdir(), 'mesa-preview-files');

/**
 * Maps an open preview file (tmp path) to the original .h5 uri string.
 * Lets the extension know which original file a closed preview belonged to,
 * so a later reopen can preview again.
 */
export const activePreviewOriginals = new Map<string, string>();

function formatCell(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return '∞';
  if (v === -Infinity) return '-∞';
  if (Object.is(v, -0) || (Number.isInteger(v) && Math.abs(v) < 1e15)) {
    return String(v);
  }
  const abs = Math.abs(v);
  if (abs !== 0 && (abs >= 1e12 || abs < 1e-9)) {
    return v.toExponential(9);
  }
  let s = v.toPrecision(12);
  if (s.includes('.') && !s.includes('e')) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  return s;
}

/** Numeric cell: sign+integer part `a`, fraction `b`, exponent `e` ('' if none). */
interface ParsedNum {
  a: string;
  b: string;
  e: string;
}

/** Parse plain decimals ("315.576", "5") and scientific ("-4.45e+48"). */
function parseNum(s: string): ParsedNum | null {
  let m = /^(-?\d+)(?:\.(\d+))?$/.exec(s);
  if (m) return { a: m[1], b: m[2] ?? '', e: '' };
  m = /^(-?\d+)\.(\d+)e([+-]\d+)$/.exec(s);
  if (m) return { a: m[1], b: m[2], e: m[3] };
  return null;
}

interface ColLayout {
  intW: number; // width of the integer part
  fracW: number; // width of the fraction part (0 = no decimals in column)
  expW: number; // width of the exponent part (0 = no exponents in column)
  tokenW: number; // width of non-numeric tokens (NaN, ∞, …)
  w: number; // final column width (incl. header)
}

/**
 * Right-align a cell within its column, lining up the decimal point and the
 * fraction digits across the whole column. Integers in a decimal column are
 * aligned as if the decimal point sits after the last digit, but without
 * printing the dot (spaces fill the fraction width instead). Scientific
 * notation keeps the exponent glued to its mantissa (fraction zero-filled to
 * the column width) so it can never be mistaken for a neighbouring column.
 */
function alignCell(s: string, meta: ColLayout): string {
  const p = parseNum(s);
  if (!p) return s.padStart(meta.w);
  const hasFrac = meta.fracW > 0;
  let body = p.a.padStart(meta.intW);
  if (hasFrac) {
    if (p.b) {
      body += '.' + (p.e ? p.b.padEnd(meta.fracW, '0') : p.b.padEnd(meta.fracW));
    } else {
      // The dot and the fraction are blank for integers.
      body += ' '.repeat(1 + meta.fracW);
    }
  }
  if (p.e) {
    body += 'e' + p.e.padStart(meta.expW);
  } else if (meta.expW > 0) {
    body += ' '.repeat(1 + meta.expW);
  }
  return body.padStart(meta.w);
}

/** Center a title over its column. */
function centerTitle(h: string, w: number): string {
  if (h.length >= w) return h;
  const left = Math.floor((w - h.length) / 2);
  return ' '.repeat(left) + h + ' '.repeat(w - h.length - left);
}

/**
 * Write a MESA log (history/profile) as an aligned text table and open it.
 * Returns true when a preview was created (and opened).
 */
export async function previewH5AsTable(uri?: vscode.Uri): Promise<boolean> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    vscode.window.showInformationMessage('Open a .h5 file first.');
    return false;
  }
  if (!target.fsPath.toLowerCase().endsWith('.h5')) {
    vscode.window.showWarningMessage('That is not an .h5 file.');
    return false;
  }

  let tmp: string | undefined;
  let reader: H5Reader | null = null;
  try {
    reader = await H5Reader.open(target.fsPath);
    diag('preview table open OK ' + target.fsPath);

    const mesa = reader.isMesaLog('/data') ? reader.getMesaColumns() : null;
    const page0 = reader.readPage('/data', 0, 0);
    const totalRows = page0.totalRows;
    const cols = page0.cols;
    if (cols === 0) {
      throw new Error('dataset "data" has no columns');
    }

    const rows = Math.min(totalRows, MAX_PREVIEW_ROWS);
    const truncated = totalRows > rows;
    const headers = mesa ? mesa.names.slice() : Array.from({ length: cols }, (_, i) => `col ${i}`);

    // Collect formatted cells (rows × cols).
    const cellGrid: string[][] = [];
    for (let off = 0; off < rows; off += CHUNK) {
      const page = reader.readPage('/data', off, Math.min(CHUNK, rows - off));
      for (let r = 0; r < page.rows; r++) {
        const row: string[] = [];
        for (let c = 0; c < cols; c++) {
          row.push(formatCell(page.values[r * cols + c]));
        }
        cellGrid.push(row);
      }
    }

    // Column layout: decimal-point alignment metadata per column.
    const layouts: ColLayout[] = headers.map((h) => ({
      intW: 0,
      fracW: 0,
      expW: 0,
      tokenW: 0,
      w: h.length,
    }));
    for (const row of cellGrid) {
      for (let c = 0; c < row.length; c++) {
        const p = parseNum(row[c]);
        if (p) {
          layouts[c].intW = Math.max(layouts[c].intW, p.a.length);
          layouts[c].fracW = Math.max(layouts[c].fracW, p.b.length);
          layouts[c].expW = Math.max(layouts[c].expW, p.e.length);
        } else {
          layouts[c].tokenW = Math.max(layouts[c].tokenW, row[c].length);
        }
      }
    }
    for (const L of layouts) {
      L.intW = Math.min(L.intW, 60);
      L.fracW = Math.min(L.fracW, 40);
      L.expW = Math.min(L.expW, 6);
      L.tokenW = Math.min(L.tokenW, 60);
      const numW =
        L.intW +
        (L.fracW > 0 ? 1 + L.fracW : 0) +
        (L.expW > 0 ? 1 + L.expW : 0);
      L.w = Math.max(numW, L.tokenW, L.w);
    }

    const lines: string[] = [];
    if (truncated) {
      lines.push('# preview of first ' + rows + ' of ' + totalRows + ' rows (full file on disk)');
    }
    lines.push(headers.map((h, c) => centerTitle(h, layouts[c].w)).join('  '));
    for (const row of cellGrid) {
      lines.push(row.map((s, c) => alignCell(s, layouts[c])).join('  '));
    }

    const originalBase = path.basename(target.fsPath);
    const previewDir = path.join(PREVIEW_ROOT, `${Date.now()}-${originalBase}`);
    fs.mkdirSync(previewDir, { recursive: true });
    const tmpFile = path.join(previewDir, originalBase);
    fs.writeFileSync(tmpFile, lines.join('\n') + '\n', 'utf8');
    // Open read-only (the preview is generated; edits are not wanted).
    try {
      fs.chmodSync(tmpFile, 0o444);
    } catch {
      /* best-effort */
    }
    diag('preview wrote ' + tmpFile + ' (' + lines.length + ' lines)');
    tmp = tmpFile;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? (err.stack || '') : '';
    diag('preview failed: ' + message + '\n' + stack);
    vscode.window.showWarningMessage('MESA HDF5 preview failed: ' + message);
    return false;
  } finally {
    reader?.close();
  }

  activePreviewOriginals.set(tmp, target.toString());
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(tmp);
    // Non-preview tab: stable, cannot be replaced by other previews.
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    diag('preview open failed: ' + message);
    activePreviewOriginals.delete(tmp);
    try {
      if (tmp.startsWith(PREVIEW_ROOT + path.sep)) fs.unlinkSync(tmp);
      if (tmp.startsWith(PREVIEW_ROOT + path.sep)) fs.rmdirSync(path.dirname(tmp));
    } catch {
      /* ignore */
    }
    vscode.window.showWarningMessage('MESA HDF5 preview open failed: ' + message);
    return false;
  }
  // Delete the preview file (and its empty folder) when its tab closes.
  const cleanup = (closed: vscode.TextDocument) => {
    if (closed.uri.fsPath !== tmp) return;
    disposable.dispose();
    activePreviewOriginals.delete(tmp);
    try {
      if (tmp.startsWith(PREVIEW_ROOT + path.sep)) fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    try {
      if (tmp.startsWith(PREVIEW_ROOT + path.sep)) fs.rmdirSync(path.dirname(tmp));
    } catch {
      /* folder not empty — leave it */
    }
    diag('preview deleted ' + tmp);
  };
  const disposable = vscode.workspace.onDidCloseTextDocument(cleanup);
  return true;
}
