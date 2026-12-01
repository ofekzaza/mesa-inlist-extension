import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { loadEmbedded, loadColumnsEmbedded } from './database';
import { validateDocument, readSettings, ValidationResult } from './validate';
import { MesaCompletionProvider, MesaHoverProvider } from './features';
import {
  validateColumnsDocument,
  MesaColumnsCompletionProvider,
  MesaColumnsHoverProvider,
} from './columns';
import { reloadFromConfiguredDir } from './reload';
import { diag } from './h5/diag';
import { previewH5AsTable, PREVIEW_ROOT, activePreviewOriginals } from './h5/preview';

const INLIST_LANG = 'mesa-inlist';
const COLUMNS_LANG = 'mesa-columns';
const SUPPORTED_LANGS = new Set([INLIST_LANG, COLUMNS_LANG]);

/** .h5 files already auto-previewed this session (avoid loops/duplicates). */
const h5AutoPreviewed = new Set<string>();

/** Preview temp files whose tab has been observed open at least once. */
const previewSeenOpen = new Set<string>();

/** Remove preview files on startup that are not currently open. */
function sweepStalePreviews(): void {
  // Which preview temp paths are still open in tabs?
  const openPaths = new Set<string>();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const u = tabUri(tab);
      if (u) openPaths.add(u.toString());
    }
  }
  const openFs = new Set<string>();
  for (const p of openPaths) {
    try {
      openFs.add(vscode.Uri.parse(p).fsPath);
    } catch {
      /* ignore */
    }
  }

  // New-style previews live under PREVIEW_ROOT (folder per original file).
  try {
    if (fs.existsSync(PREVIEW_ROOT)) {
      for (const entry of fs.readdirSync(PREVIEW_ROOT)) {
        const full = path.join(PREVIEW_ROOT, entry);
        // Skip if any file inside this folder is currently open.
        let inUse = false;
        try {
          for (const f of fs.readdirSync(full)) {
            if (openFs.has(path.join(full, f))) {
              inUse = true;
              break;
            }
          }
        } catch {
          /* not a dir */
        }
        if (!inUse) {
          try {
            fs.rmSync(full, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
    }
  } catch {
    /* ignore */
  }

  // Legacy previews from older versions lived directly in the temp dir.
  try {
    for (const entry of fs.readdirSync(os.tmpdir())) {
      if (!/^mesa-preview-.*\.txt$/.test(entry)) continue;
      const full = path.join(os.tmpdir(), entry);
      if (openFs.has(full)) continue;
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/** Extract the underlying file URI from a tab of any kind (text, custom…). */
function tabUri(tab: vscode.Tab): vscode.Uri | undefined {
  const inp = tab.input as { uri?: vscode.Uri } | undefined;
  return inp?.uri;
}

/**
 * Delete any preview temp file whose tab is no longer open (covers normal
 * closes AND preview-tab replacement, which fires no close event), and
 * unblock re-previewing its original .h5. Only files whose tab was once
 * observed open are eligible — a just-written preview is never touched
 * before it has had a chance to open.
 */
function pruneClosedPreviews(): void {
  const openPaths = new Set<string>();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const u = tabUri(tab);
      if (u) openPaths.add(u.toString());
    }
  }
  for (const [tmp, origin] of [...activePreviewOriginals]) {
    const fsPath = vscode.Uri.file(tmp).toString();
    if (openPaths.has(fsPath)) {
      previewSeenOpen.add(tmp);
      continue;
    }
    if (!previewSeenOpen.has(tmp)) continue;
    activePreviewOriginals.delete(tmp);
    h5AutoPreviewed.delete(origin);
    try {
      if (tmp.startsWith(PREVIEW_ROOT + path.sep)) fs.unlinkSync(tmp);
      if (tmp.startsWith(PREVIEW_ROOT + path.sep)) fs.rmdirSync(path.dirname(tmp));
      diag('pruned preview ' + tmp);
    } catch {
      /* already gone */
    }
  }
}

async function closeTabIfH5(uri: vscode.Uri): Promise<void> {
  const key = uri.toString();
  for (const group of vscode.window.tabGroups.all) {
    const tab = group.tabs.find((t) => tabUri(t)?.toString() === key);
    if (tab) await vscode.window.tabGroups.close(tab);
  }
}

/** Auto-open the read-only table preview for a .h5 file (once per file). */
async function maybeAutoPreviewH5Uri(uri: vscode.Uri): Promise<void> {
  if (!uri.fsPath.toLowerCase().endsWith('.h5')) return;
  const key = uri.toString();
  if (h5AutoPreviewed.has(key)) return;
  h5AutoPreviewed.add(key);
  try {
    const ok = await previewH5AsTable(uri);
    if (ok) {
      // Close the raw/binary tab for the .h5 file, once the preview tab is
      // in place (small delay lets the tab system settle).
      setTimeout(() => void closeTabIfH5(uri), 300);
    }
  } catch (err) {
    diag('auto preview failed: ' + String(err));
    h5AutoPreviewed.delete(key);
  }
}

/** When an .h5 file is opened as text, auto-open its table preview. */
function maybeAutoPreviewH5(document: vscode.TextDocument): void {
  const uri = document.uri;
  if (h5AutoPreviewed.has(uri.toString())) return;
  setTimeout(() => void maybeAutoPreviewH5Uri(uri), 250);
}

let diagnosticCollection: vscode.DiagnosticCollection;
let invalidDecoration: vscode.TextEditorDecorationType;
const debounce = new Map<string, NodeJS.Timeout>();

export function activate(context: vscode.ExtensionContext): void {
  // 1. Load the embedded control + columns databases (MESA 26.4).
  loadEmbedded();
  loadColumnsEmbedded();

  // 2. Diagnostics collection + decorations.
  diagnosticCollection = vscode.languages.createDiagnosticCollection('mesa-inlist');
  invalidDecoration = vscode.window.createTextEditorDecorationType({
    color: new vscode.ThemeColor('editorError.foreground'),
  });

  // 3. Providers. Trigger characters make value completion appear automatically
  //    after `=`, `&`, quotes and the leading dot of a logical.
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      { language: INLIST_LANG },
      new MesaCompletionProvider(),
      '=',
      '&',
      "'",
      '"',
      '.'
    ),
    vscode.languages.registerHoverProvider({ language: INLIST_LANG }, new MesaHoverProvider()),
    vscode.languages.registerCompletionItemProvider(
      { language: COLUMNS_LANG },
      new MesaColumnsCompletionProvider()
    ),
    vscode.languages.registerHoverProvider(
      { language: COLUMNS_LANG },
      new MesaColumnsHoverProvider()
    )
  );

  // 4. Commands.
  context.subscriptions.push(
    vscode.commands.registerCommand('mesaInlist.reloadDefaults', async () => {
      await reloadFromConfiguredDir();
      refreshAll();
    }),
    vscode.commands.registerCommand('mesaInlist.setLanguage', async () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        await vscode.languages.setTextDocumentLanguage(editor.document, INLIST_LANG);
        refreshDocument(editor.document);
      }
    }),
    vscode.commands.registerCommand(
      'mesaInlist.previewH5Table',
      async (uri?: vscode.Uri) => {
        await previewH5AsTable(uri);
      }
    )
  );

  // 5. Refresh on document change / open / settings change.
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!SUPPORTED_LANGS.has(e.document.languageId)) return;
      scheduleRefresh(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      // When a preview tab closes, allow re-previewing its original .h5.
      if (doc.uri.scheme === 'file') {
        const origin = activePreviewOriginals.get(doc.uri.fsPath);
        if (origin) h5AutoPreviewed.delete(origin);
      }
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.fileName.toLowerCase().endsWith('.h5')) {
        maybeAutoPreviewH5(doc);
      }
      if (!SUPPORTED_LANGS.has(doc.languageId)) return;
      refreshDocument(doc);
    }),
    // Catch .h5 tabs even when VS Code refuses to open them as text
    // ("binary or unsupported encoding"): watch the tab system directly.
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const tab of [...e.opened, ...e.changed]) {
        const res = tabUri(tab);
        if (res && res.fsPath.toLowerCase().endsWith('.h5')) {
          void maybeAutoPreviewH5Uri(res);
        }
        if (res && res.fsPath.startsWith(PREVIEW_ROOT + path.sep)) {
          previewSeenOpen.add(res.fsPath);
        }
      }
      // Clean up preview files whose tabs just closed or were replaced.
      pruneClosedPreviews();
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && SUPPORTED_LANGS.has(editor.document.languageId)) {
        refreshDocument(editor.document);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('mesaInlist')) refreshAll();
    })
  );

  // Initial pass over already-open editors.
  refreshAll();

  // Clean up old preview files from previous sessions.
  sweepStalePreviews();

  // Convert any already-open .h5 tabs (even binary/error tabs) to the preview.
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const res = tabUri(tab);
      if (res && res.fsPath.toLowerCase().endsWith('.h5')) {
        void maybeAutoPreviewH5Uri(res);
      }
    }
  }
  pruneClosedPreviews();
}

function scheduleRefresh(document: vscode.TextDocument): void {
  const key = document.uri.toString();
  const existing = debounce.get(key);
  if (existing) clearTimeout(existing);
  debounce.set(
    key,
    setTimeout(() => {
      debounce.delete(key);
      refreshDocument(document);
    }, 150)
  );
}

function refreshDocument(document: vscode.TextDocument): void {
  try {
    let result: ValidationResult;

    if (document.languageId === COLUMNS_LANG) {
      result = validateColumnsDocument(document);
    } else if (document.languageId === INLIST_LANG) {
      result = validateDocument(document, readSettings());
    } else {
      return;
    }

    diagnosticCollection.set(document.uri, result.diagnostics);

    const invalidRanges = result.invalidNameRanges;
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === document.uri.toString()) {
        editor.setDecorations(invalidDecoration, invalidRanges);
      }
    }
  } catch (err) {
    console.error('mesa-inlist: refresh failed', err);
  }
}

function refreshAll(): void {
  for (const editor of vscode.window.visibleTextEditors) {
    if (SUPPORTED_LANGS.has(editor.document.languageId)) {
      refreshDocument(editor.document);
    }
  }
}

export function deactivate(): void {
  if (diagnosticCollection) diagnosticCollection.dispose();
  for (const t of debounce.values()) clearTimeout(t);
  debounce.clear();
}
