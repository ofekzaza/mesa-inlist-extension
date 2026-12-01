/**
 * HDF5 Table Viewer - custom editor for `*.h5` files.
 *
 * Registers a read-only custom editor (`mesaInlist.h5viewer`) that shows a
 * webview with an explorable object tree (groups/datasets/attributes) and a
 * paged, sortable, searchable table of the selected dataset's values.
 */

import * as vscode from 'vscode';
import { H5Reader, H5NodeInfo, H5AttrInfo, H5DatasetPage } from './reader';
import { diag } from './diag';

export const H5_VIEW_TYPE = 'mesaInlist.h5viewer';

/** Datasets with at most this many cells are sent to the webview whole. */
const FULL_LOAD_CELLS = 2_000_000;
/** Default rows per page in paged mode. */
const DEFAULT_PAGE = 500;

class H5ViewerController {
  private disposables: vscode.Disposable[] = [];
  private reader: H5Reader | null = null;
  private log: (msg: string) => void;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly panel: vscode.WebviewPanel,
    private readonly document: vscode.CustomDocument,
    log: (msg: string) => void
  ) {
    this.log = log;
    this.log('creating viewer for ' + document.uri.fsPath);
    this.panel.webview.html = this.html();
    // Diagnostic: confirm the webview accepted the HTML.
    try {
      const back = this.panel.webview.html || '';
      if (back.length > 0 && !back.includes('h5viewer/app.js')) {
        this.log('html readback missing app.js! head=' + back.slice(0, 120));
      }
    } catch (err) {
      this.log('html readback failed: ' + String(err));
    }
    this.panel.webview.onDidReceiveMessage(
      (msg) => void this.onMessage(msg),
      null,
      this.disposables
    );
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    void this.init();
  }

  private async init(): Promise<void> {
    // Robust handshake: the webview re-requests the structure until it gets
    // it, so a slow boot or a dropped first message can never leave the UI
    // stuck on "Loading…".
    try {
      this.reader = await H5Reader.open(this.document.uri.fsPath);
      this.log('file opened');
      this.postStructure();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('open failed: ' + message);
      this.post({ type: 'error', message });
    }
  }

  private postStructure(): void {
    if (!this.reader) return;
    try {
      const structure = this.reader.getStructure();
      this.post({
        type: 'structure',
        structure,
        attrs: this.reader.getAttributes(),
        fileName: this.document.uri.fsPath.split(/[\\/]/).pop() || '',
        isMesaLog: this.reader.isMesaLog('/data'),
      });
    } catch (err) {
      this.log('structure post failed: ' + String(err));
      this.post({ type: 'error', message: String(err instanceof Error ? err.message : err) });
    }
  }

  private post(message: unknown, transfer?: ArrayBuffer[]): void {
    try {
      if (transfer && transfer.length) {
        (this.panel.webview.postMessage as any)(message, transfer);
      } else {
        this.panel.webview.postMessage(message);
      }
    } catch {
      /* panel disposed */
    }
  }

  private async onMessage(msg: any): Promise<void> {
    if (!this.reader) return;
    switch (msg?.type) {
      case 'ready':
        // The webview (re)announces itself; (re)send the structure so a
        // late boot or lost first message is always recovered.
        this.log('webview ready -> repost structure');
        this.postStructure();
        break;
      case 'clientLog':
        this.log('webview: ' + String(msg.message));
        break;
      case 'clientError':
        this.log('webview error: ' + String(msg.message));
        break;
      case 'requestPage': {
        const { path, offset, limit } = msg;
        try {
          const page = this.reader.readPage(path, offset, limit || DEFAULT_PAGE);
          this.log(`page ${path} @${offset} -> ${page.rows} rows`);
          this.post({ type: 'page', path, offset, page: pageToJson(page) }, [
            page.values.buffer as ArrayBuffer,
          ]);
        } catch (err) {
          this.log('page failed: ' + String(err));
          this.post({ type: 'error', message: String(err instanceof Error ? err.message : err) });
        }
        break;
      }
      case 'requestFull': {
        const { path } = msg;
        try {
          const cells = this.cellCount(path);
          if (cells !== null && cells <= FULL_LOAD_CELLS) {
            const rows = Math.max(1, Math.ceil(cells / Math.max(1, this.colCount(path))));
            const page = this.reader.readPage(path, 0, rows);
            this.log(`full ${path} -> ${page.rows} rows x ${page.cols} cols`);
            this.post({ type: 'full', path, page: pageToJson(page) }, [
              page.values.buffer as ArrayBuffer,
            ]);
          } else {
            this.log(`fullTooBig ${path} cells=${cells}`);
            this.post({ type: 'fullTooBig', path, cells });
          }
        } catch (err) {
          this.log('full failed: ' + String(err));
          this.post({ type: 'error', message: String(err instanceof Error ? err.message : err) });
        }
        break;
      }
      case 'requestNodeAttrs': {
        const { path } = msg;
        try {
          this.post({ type: 'nodeAttrs', path, attrs: this.reader.getNodeAttributes(path) });
        } catch (err) {
          this.post({ type: 'error', message: String(err instanceof Error ? err.message : err) });
        }
        break;
      }
    }
  }

  private cellCount(nodePath: string): number | null {
    try {
      const structure = this.reader!.getStructure();
      const find = (nodes: H5NodeInfo[]): H5NodeInfo | undefined => {
        for (const n of nodes) {
          if (n.path === nodePath) return n;
          if (n.children) {
            const hit = find(n.children);
            if (hit) return hit;
          }
        }
        return undefined;
      };
      const node = find(structure);
      if (!node || !node.shape || node.shape.length === 0) return null;
      return node.shape.reduce((a, b) => a * b, 1);
    } catch {
      return null;
    }
  }

  private colCount(nodePath: string): number {
    try {
      const structure = this.reader!.getStructure();
      const find = (nodes: H5NodeInfo[]): H5NodeInfo | undefined => {
        for (const n of nodes) {
          if (n.path === nodePath) return n;
          if (n.children) {
            const hit = find(n.children);
            if (hit) return hit;
          }
        }
        return undefined;
      };
      const node = find(structure);
      if (!node || !node.shape || node.shape.length === 0) return 1;
      if (node.shape.length === 1) return 1;
      return node.shape.slice(1).reduce((a, b) => a * b, 1);
    } catch {
      return 1;
    }
  }

  private html(): string {
    const media = (f: string) =>
      this.panel.webview.asWebviewUri(
        vscode.Uri.joinPath(this.context.extensionUri, 'media', 'h5viewer', f)
      );
    const cssUri = media('style.css').toString();
    const jsUri = media('app.js').toString();
    diag('html() cssUri=' + cssUri);
    diag('html() jsUri=' + jsUri);
    diag('html() cspSource=' + this.panel.webview.cspSource);
    const csp = this.panel.webview.cspSource;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src ${csp} data:; style-src ${csp}; script-src ${csp}; font-src ${csp};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>HDF5 Viewer</title>
<link rel="stylesheet" href="${media('style.css')}">
</head>
<body>
  <div id="app">
    <header id="topbar">
      <div id="title-area">
        <span id="filename"></span>
        <span id="badge" class="badge hidden"></span>
      </div>
      <div id="toolbar" class="hidden">
        <button id="btn-first" class="icon-btn" title="First page">⏮</button>
        <button id="btn-prev" class="icon-btn" title="Previous page">◀</button>
        <span id="page-label">page 1/1</span>
        <button id="btn-next" class="icon-btn" title="Next page">▶</button>
        <button id="btn-last" class="icon-btn" title="Last page">⏭</button>
        <span id="row-range"></span>
        <span class="sep"></span>
        <label>Rows/page
          <select id="page-size">
            <option value="100">100</option>
            <option value="500" selected>500</option>
            <option value="2000">2000</option>
          </select>
        </label>
        <input id="search" type="search" placeholder="Search in table…" title="Filters the current view">
        <button id="btn-reset" class="icon-btn hidden" title="Reset sort/filter">✕</button>
      </div>
    </header>
    <div id="body">
      <nav id="sidebar">
        <section>
          <h2 class="section-title">Structure</h2>
          <div id="tree" class="tree"></div>
        </section>
        <section>
          <h2 class="section-title">Attributes</h2>
          <div id="attrs" class="attrs"></div>
        </section>
      </nav>
      <main id="main">
        <div id="empty-state">Loading HDF5 file…</div>
        <div id="table-wrap" class="hidden">
          <table id="data-table">
            <thead id="table-head"></thead>
            <tbody id="table-body"></tbody>
          </table>
        </div>
      </main>
    </div>
    <footer id="statusbar">
      <span id="status-left"></span>
      <span id="status-right"></span>
    </footer>
  </div>
  <script src="${media('app.js')}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    this.reader?.close();
    this.reader = null;
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

function pageToJson(page: H5DatasetPage): {
  cols: number;
  rows: number;
  names: string[];
  isInt: boolean[];
  totalRows: number;
  strings?: string[];
  values: Float64Array;
} {
  return {
    cols: page.cols,
    rows: page.rows,
    names: page.names,
    isInt: page.isInt,
    totalRows: page.totalRows,
    strings: page.strings,
    values: page.values,
  };
}

class H5CustomDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri) {}
  dispose(): void {}
}

export class H5CustomEditorProvider implements vscode.CustomReadonlyEditorProvider {
  static register(context: vscode.ExtensionContext): vscode.Disposable {
    const provider = new H5CustomEditorProvider(context);
    return vscode.window.registerCustomEditorProvider(
      H5_VIEW_TYPE,
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    );
  }

  private readonly output: vscode.OutputChannel;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.output = vscode.window.createOutputChannel('MESA HDF5 Viewer');
  }

  private log(msg: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${msg}`);
    diag(msg);
  }

  async openCustomDocument(uri: vscode.Uri): Promise<vscode.CustomDocument> {
    this.log('openCustomDocument ' + uri.fsPath);
    return new H5CustomDocument(uri);
  }

  async resolveCustomEditor(
    document: vscode.CustomDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    try {
      new H5ViewerController(this.context, webviewPanel, document, (m) => this.log(m));
    } catch (err) {
      this.log('resolveCustomEditor failed: ' + String(err));
      throw err;
    }
  }
}
