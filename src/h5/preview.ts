/**
 * Dead-simple "Preview as Table" fallback for `.h5` MESA logs.
 *
 * Reads the `data` dataset of a MESA history/profile HDF5 file and writes a
 * TSV (tab-separated) preview to a temp file, then opens it in a normal
 * editor tab. No webview, no custom editor — just text, so it cannot get
 * stuck on "Loading…".
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { H5Reader } from './reader';
import { diag } from './diag';

/** Hard cap on previewed rows (the full file stays untouched). */
const MAX_PREVIEW_ROWS = 50_000;
const CHUNK = 5_000;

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
 * Write a MESA log (history/profile) as TSV and open it in the editor.
 * Returns a human-readable status string.
 */
export async function previewH5AsTable(uri?: vscode.Uri): Promise<string | undefined> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    vscode.window.showInformationMessage('Open a .h5 file first.');
    return undefined;
  }
  if (!target.fsPath.toLowerCase().endsWith('.h5')) {
    vscode.window.showWarningMessage('That is not an .h5 file.');
    return undefined;
  }

  const opened = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'MESA HDF5: building table preview…' },
    async () => {
      let reader: H5Reader | null = null;
      try {
        reader = await H5Reader.open(target.fsPath);
        diag('preview open OK ' + target.fsPath);

        const mesa = reader.isMesaLog('/data') ? reader.getMesaColumns() : null;
        const page0 = reader.readPage('/data', 0, 0);
        const totalRows = page0.totalRows;
        const cols = page0.cols;
        if (cols === 0) {
          throw new Error('dataset "data" has no columns');
        }

        const rows = Math.min(totalRows, MAX_PREVIEW_ROWS);
        const truncated = totalRows > rows;

        const tmp = path.join(
          os.tmpdir(),
          `mesa-preview-${Date.now()}.tsv`
        );
        const lines: string[] = [];
        if (truncated) {
          lines.push(`# preview of first ${rows} of ${totalRows} rows (full file on disk)`);
        }

        // Header
        const names = mesa ? mesa.names : Array.from({ length: cols }, (_, i) => `col ${i}`);
        lines.push(names.join('\t'));

        for (let off = 0; off < rows; off += CHUNK) {
          const page = reader.readPage('/data', off, Math.min(CHUNK, rows - off));
          const n = page.rows;
          for (let r = 0; r < n; r++) {
            const cells: string[] = [];
            for (let c = 0; c < cols; c++) {
              const v = page.values[r * cols + c];
              cells.push(formatCell(v));
            }
            lines.push(cells.join('\t'));
          }
        }

        fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
        return tmp;
      } finally {
        reader?.close();
      }
    }
  );

  if (!opened) return 'preview failed';
  const doc = await vscode.workspace.openTextDocument(opened);
  await vscode.window.showTextDocument(doc, { preview: true });
  return 'opened ' + opened;
}
