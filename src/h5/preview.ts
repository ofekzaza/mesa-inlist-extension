/**
 * Dead-simple text previews for `.h5` MESA logs.
 *
 * - `previewH5AsTable`: renders the MESA `data` dataset as TSV and opens it
 *   in a normal editor tab.
 * - `previewH5Structure`: renders the file's groups/datasets/attributes as a
 *   plain-text outline.
 *
 * No webview, no custom editor — just text, so it cannot get stuck.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { H5Reader, H5NodeInfo } from './reader';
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

function openTempFile(lines: string[], prefix: string, ext: string): Promise<string | undefined> {
  const tmp = path.join(os.tmpdir(), `${prefix}-${Date.now()}.${ext}`);
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
  diag('preview wrote ' + tmp + ' (' + lines.length + ' lines)');
  return (async () => {
    const doc = await vscode.workspace.openTextDocument(tmp);
    await vscode.window.showTextDocument(doc, { preview: true });
    return tmp;
  })();
}

/**
 * Write a MESA log (history/profile) as TSV and open it in the editor.
 */
export async function previewH5AsTable(uri?: vscode.Uri): Promise<void> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    vscode.window.showInformationMessage('Open a .h5 file first.');
    return;
  }
  if (!target.fsPath.toLowerCase().endsWith('.h5')) {
    vscode.window.showWarningMessage('That is not an .h5 file.');
    return;
  }

  const tmp = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'MESA HDF5: building table preview…' },
    async () => {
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

        const lines: string[] = [];
        if (truncated) {
          lines.push(`# preview of first ${rows} of ${totalRows} rows (full file on disk)`);
        }

        const names = mesa ? mesa.names : Array.from({ length: cols }, (_, i) => `col ${i}`);
        lines.push(names.join('\t'));

        for (let off = 0; off < rows; off += CHUNK) {
          const page = reader.readPage('/data', off, Math.min(CHUNK, rows - off));
          for (let r = 0; r < page.rows; r++) {
            const cells: string[] = [];
            for (let c = 0; c < cols; c++) {
              cells.push(formatCell(page.values[r * cols + c]));
            }
            lines.push(cells.join('\t'));
          }
        }
        return openTempFile(lines, 'mesa-preview', 'tsv');
      } finally {
        reader?.close();
      }
    }
  );
  if (!tmp) {
    vscode.window.showWarningMessage('Could not create the table preview.');
  }
}

/** Render the HDF5 object tree + attributes as plain text. */
function renderStructure(nodes: H5NodeInfo[], depth: number, out: string[]): void {
  const pad = '  '.repeat(depth);
  for (const n of nodes) {
    if (n.kind === 'group') {
      out.push(`${pad}${n.name}/`);
      renderStructure(n.children ?? [], depth + 1, out);
    } else {
      const shape = n.shape && n.shape.length ? '(' + n.shape.join(' × ') + ')' : '(scalar)';
      out.push(`${pad}${n.name}   ${shape} ${n.dtype || ''}`);
    }
  }
}

/**
 * Write a text outline of the file (groups, datasets, attributes) and open it.
 */
export async function previewH5Structure(uri?: vscode.Uri): Promise<void> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    vscode.window.showInformationMessage('Open a .h5 file first.');
    return;
  }
  if (!target.fsPath.toLowerCase().endsWith('.h5')) {
    vscode.window.showWarningMessage('That is not an .h5 file.');
    return;
  }

  let reader: H5Reader | null = null;
  try {
    reader = await H5Reader.open(target.fsPath);
    const lines: string[] = [`# HDF5 structure: ${target.fsPath}`];
    const attrs = reader.getAttributes();
    if (attrs.length) {
      lines.push('');
      lines.push('# attributes:');
      for (const a of attrs) lines.push(`${a.name} = ${a.text}`);
    }
    lines.push('');
    lines.push('# datasets:');
    renderStructure(reader.getStructure(), 0, lines);
    await openTempFile(lines, 'mesa-structure', 'txt');
  } finally {
    reader?.close();
  }
}
