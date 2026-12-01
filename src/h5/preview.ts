/**
 * Dead-simple text preview for `.h5` MESA logs.
 *
 * Renders the MESA `data` dataset as an aligned, fixed-width table (each
 * column's title and values line up) and opens it in a normal editor tab.
 * No webview, no custom editor — just text, so it cannot get stuck.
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

/** Plain-decimal string (e.g. "315.576" or an integer "5") vs. token. */
function splitDecimal(s: string): { a: string; b: string } | null {
  const m = /^(-?\d+)(?:\.(\d+))?$/.exec(s);
  return m ? { a: m[1], b: m[2] ?? '' } : null;
}

interface ColLayout {
  intW: number; // width of the integer part
  fracW: number; // width of the fraction part (0 = no decimals in column)
  tokenW: number; // width of non-decimal tokens
  w: number; // final column width (incl. header)
}

/**
 * Right-align a cell within its column, lining up the decimal point and the
 * fraction digits across the whole column. Integers in a decimal column are
 * aligned as if the decimal point sits after the last digit, but without
 * printing the dot (spaces fill the fraction width instead).
 */
function alignCell(s: string, meta: ColLayout): string {
  const dec = splitDecimal(s);
  if (dec) {
    let body: string;
    if (meta.fracW > 0) {
      body =
        dec.a.padStart(meta.intW) +
        (dec.b ? '.' + dec.b.padEnd(meta.fracW) : ' '.repeat(meta.fracW));
    } else {
      body = dec.a.padStart(meta.intW);
    }
    return body.padStart(meta.w);
  }
  return s.padStart(meta.w);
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

  const tmp = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'MESA HDF5: building table preview…' },
    async (): Promise<string | undefined> => {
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
        const layouts: ColLayout[] = headers.map((h) => ({ intW: 0, fracW: 0, tokenW: 0, w: h.length }));
        for (const row of cellGrid) {
          for (let c = 0; c < row.length; c++) {
            const dec = splitDecimal(row[c]);
            if (dec) {
              layouts[c].intW = Math.max(layouts[c].intW, dec.a.length);
              layouts[c].fracW = Math.max(layouts[c].fracW, dec.b.length);
            } else {
              layouts[c].tokenW = Math.max(layouts[c].tokenW, row[c].length);
            }
          }
        }
        for (const L of layouts) {
          L.intW = Math.min(L.intW, 22);
          L.fracW = Math.min(L.fracW, 12);
          L.tokenW = Math.min(L.tokenW, 26);
          L.w = Math.max(
            L.intW + (L.fracW > 0 ? 1 + L.fracW : 0),
            L.tokenW,
            L.w
          );
        }

        const lines: string[] = [];
        if (truncated) {
          lines.push('# preview of first ' + rows + ' of ' + totalRows + ' rows (full file on disk)');
        }
        lines.push(headers.map((h, c) => centerTitle(h, layouts[c].w)).join('  '));
        for (const row of cellGrid) {
          lines.push(row.map((s, c) => alignCell(s, layouts[c])).join('  '));
        }

        const tmpFile = path.join(os.tmpdir(), `mesa-preview-${Date.now()}.txt`);
        fs.writeFileSync(tmpFile, lines.join('\n') + '\n', 'utf8');
        diag('preview wrote ' + tmpFile + ' (' + lines.length + ' lines)');
        return tmpFile;
      } finally {
        reader?.close();
      }
    }
  );

  if (!tmp) {
    vscode.window.showWarningMessage('Could not create the table preview.');
    return false;
  }
  const doc = await vscode.workspace.openTextDocument(tmp);
  await vscode.window.showTextDocument(doc, { preview: true });
  return true;
}
