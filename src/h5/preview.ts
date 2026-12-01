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
        const names = mesa ? mesa.names : Array.from({ length: cols }, (_, i) => `col ${i}`);

        // Collect formatted cells (rows × cols); index column included.
        const headers = ['#', ...names];
        const cellGrid: string[][] = [];
        for (let off = 0; off < rows; off += CHUNK) {
          const page = reader.readPage('/data', off, Math.min(CHUNK, rows - off));
          for (let r = 0; r < page.rows; r++) {
            const row: string[] = [String(off + r + 1)];
            for (let c = 0; c < cols; c++) {
              row.push(formatCell(page.values[r * cols + c]));
            }
            cellGrid.push(row);
          }
        }

        // Column widths = max(header, cell) per column.
        const widths = headers.map((h, c) => {
          let w = h.length;
          for (const row of cellGrid) {
            const len = row[c].length;
            if (len > w) w = len;
          }
          return Math.min(w, 24); // cap ultra-wide cells
        });

        const pad = (s: string, w: number) => s.padStart(w);
        const lines: string[] = [];
        if (truncated) {
          lines.push('# preview of first ' + rows + ' of ' + totalRows + ' rows (full file on disk)');
        }
        lines.push(headers.map((h, c) => pad(h, widths[c])).join('  '));
        for (const row of cellGrid) {
          lines.push(row.map((s, c) => pad(s, widths[c])).join('  '));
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
