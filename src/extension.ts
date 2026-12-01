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
import { previewH5AsTable } from './h5/preview';

const INLIST_LANG = 'mesa-inlist';
const COLUMNS_LANG = 'mesa-columns';
const SUPPORTED_LANGS = new Set([INLIST_LANG, COLUMNS_LANG]);

/** .h5 files already auto-previewed this session (avoid loops/duplicates). */
const h5AutoPreviewed = new Set<string>();

/** When an .h5 file is opened as text, auto-open its table preview and close
 *  the raw tab — "enter the file → see the table". */
function maybeAutoPreviewH5(document: vscode.TextDocument): void {
  if (!document.fileName.toLowerCase().endsWith('.h5')) return;
  const key = document.uri.toString();
  if (h5AutoPreviewed.has(key)) return;
  h5AutoPreviewed.add(key);
  setTimeout(() => {
    void (async () => {
      try {
        const ok = await previewH5AsTable(document.uri);
        if (ok) {
          // Close the raw text/binary tab for the .h5 file.
          for (const group of vscode.window.tabGroups.all) {
            const tab = group.tabs.find(
              (t) =>
                t.input instanceof vscode.TabInputText &&
                t.input.uri.toString() === key
            );
            if (tab) await vscode.window.tabGroups.close(tab);
          }
        }
      } catch (err) {
        diag('auto preview failed: ' + String(err));
        h5AutoPreviewed.delete(key);
      }
    })();
  }, 250);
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
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.fileName.toLowerCase().endsWith('.h5')) {
        maybeAutoPreviewH5(doc);
      }
      if (!SUPPORTED_LANGS.has(doc.languageId)) return;
      refreshDocument(doc);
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
