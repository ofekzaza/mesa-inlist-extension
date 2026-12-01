/* MESA HDF5 Table Viewer - webview client */

(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const reportError = (label, err) => {
    try {
      vscode.postMessage({
        type: 'clientError',
        message: label + ': ' + (err && err.message ? err.message : String(err)),
      });
    } catch {
      /* webview gone */
    }
  };

  window.addEventListener('error', (e) => reportError('window error', e.error || e.message));
  window.addEventListener('unhandledrejection', (e) => reportError('unhandled rejection', e.reason));

  const state = {
    structure: null,
    attrs: [],
    isMesaLog: false,
    selectedPath: null,
    /**
     * Full-dataset mode: one big Float64Array + row count.
     * String datasets: `strings` (rows×1).
     */
    full: { data: null, rows: 0, cols: 0, names: [], isInt: [], strings: null },
    /** Paged mode. */
    paged: { data: null, rows: 0, cols: 0, names: [], isInt: [], strings: null, totalRows: 0, offset: 0, loading: false },
    sort: { col: -1, dir: 1 },
    search: '',
    pageSize: 500,
    selectedCell: null,
    currentRowOffset: 0,
  };

  const $ = (id) => document.getElementById(id);

  const els = {
    filename: $('filename'),
    badge: $('badge'),
    toolbar: $('toolbar'),
    tree: $('tree'),
    attrs: $('attrs'),
    empty: $('empty-state'),
    tableWrap: $('table-wrap'),
    head: $('table-head'),
    body: $('table-body'),
    statusLeft: $('status-left'),
    statusRight: $('status-right'),
    pageLabel: $('page-label'),
    rowRange: $('row-range'),
    btnFirst: $('btn-first'),
    btnPrev: $('btn-prev'),
    btnNext: $('btn-next'),
    btnLast: $('btn-last'),
    pageSize: $('page-size'),
    search: $('search'),
    btnReset: $('btn-reset'),
  };

  /* ---------------- formatting ---------------- */

  function fmtNum(v) {
    if (typeof v !== 'number' || Number.isNaN(v)) return 'NaN';
    if (v === Infinity) return '∞';
    if (v === -Infinity) return '-∞';
    if (Object.is(v, -0)) v = 0;
    if (Number.isInteger(v)) return String(v);
    const abs = Math.abs(v);
    if (abs !== 0 && (abs >= 1e6 || abs < 1e-4)) {
      return v.toExponential(6);
    }
    return String(Math.round(v * 1e7) / 1e7);
  }

  function formatCell(value, isInt) {
    if (typeof value === 'string') return value;
    if (isInt) {
      const r = Math.round(value);
      return Number.isSafeInteger(r) ? String(r) : fmtNum(value);
    }
    return fmtNum(value);
  }

  /* ---------------- table rendering ---------------- */

  function activeRows() {
    if (state.full.data || state.full.strings) {
      return { data: state.full.data, strings: state.full.strings, rows: state.full.rows, offset: 0 };
    }
    return {
      data: state.paged.data,
      strings: state.paged.strings,
      rows: state.paged.rows,
      offset: state.paged.offset,
    };
  }

  function colCount() {
    return (state.full.data || state.full.strings) ? state.full.cols : state.paged.cols;
  }
  function isIntCol(i) {
    return (state.full.data || state.full.strings ? state.full.isInt : state.paged.isInt)[i] || false;
  }
  function colName(i) {
    return (state.full.data || state.full.strings ? state.full.names : state.paged.names)[i] || 'col ' + i;
  }

  function cellAt(src, rowIdx, col) {
    if (src.strings) return src.strings[rowIdx];
    return src.data[rowIdx * src.cols + col];
  }

  function matchesSearch(row, rowIdx) {
    const q = state.search.toLowerCase();
    if (!q) return true;
    const cols = colCount();
    const src = activeRows();
    for (let c = 0; c < cols; c++) {
      const v = cellAt(src, rowIdx, c);
      const s = (typeof v === 'number' ? fmtNum(v) : String(v)).toLowerCase();
      if (s.includes(q)) return true;
    }
    return false;
  }

  function sortedIndices(rowsCount) {
    const { col, dir } = state.sort;
    if (col < 0 || !state.full.data || state.full.rows === 0) return null;
    const cols = state.full.cols;
    const data = state.full.data;
    const order = new Array(rowsCount);
    for (let i = 0; i < rowsCount; i++) order[i] = i;
    order.sort((a, b) => {
      const va = data[a * cols + col];
      const vb = data[b * cols + col];
      if (va < vb) return -dir;
      if (va > vb) return dir;
      return 0;
    });
    return order;
  }

  function renderTable() {
    const src = activeRows();
    if (!src.data) return;
    const cols = colCount();
    const order = sortedIndices(src.rows);

    // header
    let headHtml = '<tr><th class="rownum">#</th>';
    for (let c = 0; c < cols; c++) {
      const name = colName(c);
      const sub = isIntCol(c) ? 'int' : 'float';
      const arrow = state.sort.col === c ? (state.sort.dir === 1 ? ' ↑' : ' ↓') : '';
      headHtml += `<th data-col="${c}" title="Sort by ${name}">${escapeHtml(name)}<span class="sub">${sub}${arrow}</span></th>`;
    }
    headHtml += '</tr>';
    els.head.innerHTML = headHtml;

    // body
    let bodyHtml = '';
    const shown = [];
    for (let r = 0; r < src.rows; r++) {
      const globalRow = src.offset + r;
      if (!matchesSearch(src.data, r)) continue;
      shown.push({ r, globalRow });
      bodyHtml += `<tr data-row="${r}" data-global="${globalRow}"><td class="rownum">${globalRow + 1}</td>`;
      for (let c = 0; c < cols; c++) {
        const v = cellAt(src, r, c);
        const isNum = typeof v === 'number';
        const cls = isNum && !Number.isFinite(v) ? 'special' : !isNum ? '' : isIntCol(c) ? 'int-cell' : '';
        bodyHtml += `<td data-row="${r}" data-col="${c}" data-global="${globalRow}" class="${cls}">${escapeHtml(isNum ? formatCell(v, isIntCol(c)) : String(v))}</td>`;
      }
      bodyHtml += '</tr>';
    }
    els.body.innerHTML = bodyHtml;

    if (shown.length === 0) {
      els.body.innerHTML = '<tr><td colspan="' + (cols + 1) + '" style="text-align:left;color:var(--fg-dim);padding:12px">No rows match.</td></tr>';
    }

    const total = (state.full.data || state.full.strings) ? state.full.rows : state.paged.totalRows;
    const start = src.offset + 1;
    const end = Math.min(src.offset + src.rows, total);
    els.rowRange.textContent = total > 0 ? `rows ${start}–${end} of ${total}` : '';

    if (state.full.data || state.full.strings) {
      els.pageLabel.textContent = `all ${total} rows`;
      els.btnFirst.disabled = els.btnPrev.disabled = els.btnNext.disabled = els.btnLast.disabled = true;
    } else {
      updatePager();
    }
    els.statusLeft.textContent = state.search
      ? `${shown.length} rows shown (filtered)`
      : `${src.rows} rows`;
  }

  function updatePager() {
    const total = state.paged.totalRows;
    const size = state.pageSize;
    const pages = Math.max(1, Math.ceil(total / size));
    const cur = Math.floor(state.paged.offset / size) + 1;
    els.pageLabel.textContent = `page ${cur}/${pages}`;
    els.btnFirst.disabled = cur <= 1;
    els.btnPrev.disabled = cur <= 1;
    els.btnNext.disabled = cur >= pages;
    els.btnLast.disabled = cur >= pages;
    els.pageSize.value = String(size);
  }

  /* ---------------- tree ---------------- */

  function buildTree() {
    const root = document.createElement('div');
    const render = (nodes, container) => {
      for (const node of nodes) {
        if (node.kind === 'group') {
          const row = document.createElement('div');
          row.className = 'tree-node';
          const id = 'g-' + Math.random().toString(36).slice(2);
          row.innerHTML = `<span class="twisty">▸</span><span class="icon">📁</span><span>${escapeHtml(node.name)}</span><span class="meta">${node.children ? node.children.length : 0}</span>`;
          const childrenWrap = document.createElement('div');
          childrenWrap.className = 'tree-children';
          childrenWrap.style.display = 'none';
          row.addEventListener('click', () => {
            const collapsed = childrenWrap.style.display === 'none';
            childrenWrap.style.display = collapsed ? '' : 'none';
            row.querySelector('.twisty').textContent = collapsed ? '▾' : '▸';
          });
          render(node.children || [], childrenWrap);
          container.appendChild(row);
          container.appendChild(childrenWrap);
        } else {
          const row = document.createElement('div');
          row.className = 'tree-node';
          const shape = node.shape && node.shape.length ? '(' + node.shape.join(' × ') + ')' : '';
          const dtype = node.dtype || '';
          const meta = (shape ? shape + ' ' : '') + dtype;
          row.innerHTML = `<span class="twisty"></span><span class="icon">▦</span><span>${escapeHtml(node.name)}</span><span class="meta">${escapeHtml(meta)}</span>`;
          row.addEventListener('click', () => selectDataset(node, row));
          container.appendChild(row);
        }
      }
    };
    render(state.structure || [], root);
    els.tree.innerHTML = '';
    els.tree.appendChild(root);
  }

  function selectDataset(node, rowEl) {
    if (state.selectedPath === node.path) return;
    state.selectedPath = node.path;
    state.full = { data: null, rows: 0, cols: 0, names: [], isInt: [], strings: null };
    state.paged = { data: null, rows: 0, cols: 0, names: [], isInt: [], strings: null, totalRows: 0, offset: 0, loading: false };
    state.sort = { col: -1, dir: 1 };
    state.search = '';
    els.search.value = '';
    document.querySelectorAll('.tree-node.selected').forEach((el) => el.classList.remove('selected'));
    if (rowEl) rowEl.classList.add('selected');
    els.empty.classList.add('hidden');
    els.tableWrap.classList.remove('hidden');

    const maxCells = 2000000;
    const cells = (node.shape || []).reduce((a, b) => a * b, 1);
    if (cells <= maxCells) {
      vscode.postMessage({ type: 'requestFull', path: node.path });
    } else {
      state.paged.totalRows = node.shape[0] || 0;
      state.paged.cols = node.shape.length >= 2 ? node.shape.slice(1).reduce((a, b) => a * b, 1) : 1;
      requestPage(0);
    }
    vscode.postMessage({ type: 'requestNodeAttrs', path: node.path });
  }

  function requestPage(offset) {
    if (state.paged.loading) return;
    state.paged.loading = true;
    state.paged.offset = offset;
    vscode.postMessage({
      type: 'requestPage',
      path: state.selectedPath,
      offset,
      limit: state.pageSize,
    });
  }

  /* ---------------- messaging ---------------- */

  window.addEventListener('message', (event) => {
    const msg = event.data;
    try {
      handleMessage(msg);
    } catch (err) {
      reportError('message handler', err);
    }
  });

  // Announce ourselves AFTER the listener above is attached, and keep
  // re-announcing until the extension sends the structure (each `ready` makes
  // the extension re-post it) — so a slow boot or a lost first message can
  // never leave the UI stuck on "Loading…".
  let gotStructure = false;
  const readyTimer = setInterval(() => {
    if (gotStructure) {
      clearInterval(readyTimer);
      return;
    }
    try {
      vscode.postMessage({ type: 'ready' });
    } catch {
      clearInterval(readyTimer);
    }
  }, 300);
  vscode.postMessage({ type: 'ready' });
  vscode.postMessage({ type: 'clientLog', message: 'app.js started' });

  function handleMessage(msg) {
    switch (msg.type) {
      case 'structure':
        gotStructure = true;
        clearInterval(readyTimer);
        state.structure = msg.structure;
        state.attrs = msg.attrs || [];
        state.isMesaLog = !!msg.isMesaLog;
        els.filename.textContent = msg.fileName || '';
        if (state.isMesaLog) {
          els.badge.textContent = 'MESA log';
          els.badge.classList.remove('hidden');
        }
        els.empty.textContent = 'Select a dataset in the tree to view its values.';
        buildTree();
        renderAttrs(state.attrs);
        break;

      case 'full': {
        state.full.strings = msg.page.strings || null;
        state.full.data = msg.page.strings ? null : new Float64Array(msg.page.values);
        state.full.rows = msg.page.rows;
        state.full.cols = msg.page.cols;
        state.full.names = msg.page.names;
        state.full.isInt = msg.page.isInt;
        state.paged.data = null;
        state.paged.strings = null;
        els.toolbar.classList.remove('hidden');
        renderTable();
        break;
      }

      case 'page': {
        state.paged.loading = false;
        state.paged.strings = msg.page.strings || null;
        state.paged.data = msg.page.strings ? null : new Float64Array(msg.page.values);
        state.paged.rows = msg.page.rows;
        state.paged.cols = msg.page.cols;
        state.paged.names = msg.page.names;
        state.paged.isInt = msg.page.isInt;
        state.paged.totalRows = msg.page.totalRows;
        els.toolbar.classList.remove('hidden');
        renderTable();
        break;
      }

      case 'fullTooBig':
        els.empty.textContent = 'This dataset is too large to load at once — select a smaller dataset.';
        els.empty.classList.remove('hidden');
        els.tableWrap.classList.add('hidden');
        break;

      case 'nodeAttrs':
        if (msg.attrs && msg.attrs.length) renderAttrs(msg.attrs);
        break;

      case 'error': {
        gotStructure = true;
        clearInterval(readyTimer);
        els.empty.textContent = 'Error: ' + (msg.message || 'unknown');
        els.empty.classList.remove('hidden');
        els.tableWrap.classList.add('hidden');
        els.statusRight.textContent = 'error';
        break;
      }
    }
  }

  function renderAttrs(attrs) {
    if (!attrs.length) {
      els.attrs.innerHTML = '<div style="color:var(--fg-dim);padding:4px 12px">(none)</div>';
      return;
    }
    let html = '';
    for (const a of attrs) {
      html += `<div class="attr-row" title="${escapeHtml(a.name)}"><div class="attr-name">${escapeHtml(a.name)}</div><div class="attr-value">${escapeHtml(a.text)}</div></div>`;
    }
    els.attrs.innerHTML = html;
  }

  /* ---------------- controls ---------------- */

  function goPage(dir) {
    const size = state.pageSize;
    const total = state.paged.totalRows;
    let off = state.paged.offset;
    if (dir === 'first') off = 0;
    else if (dir === 'prev') off = Math.max(0, off - size);
    else if (dir === 'next') off = Math.min(total - 1, off + size);
    else if (dir === 'last') off = Math.max(0, Math.floor((total - 1) / size) * size);
    if (off !== state.paged.offset) requestPage(off);
  }

  els.btnFirst.addEventListener('click', () => goPage('first'));
  els.btnPrev.addEventListener('click', () => goPage('prev'));
  els.btnNext.addEventListener('click', () => goPage('next'));
  els.btnLast.addEventListener('click', () => goPage('last'));

  els.pageSize.addEventListener('change', () => {
    state.pageSize = parseInt(els.pageSize.value, 10) || 500;
    if (!state.full.data && state.selectedPath) requestPage(0);
  });

  els.search.addEventListener('input', () => {
    state.search = els.search.value.trim();
    els.btnReset.classList.toggle('hidden', !state.search);
    renderTable();
  });

  els.btnReset.addEventListener('click', () => {
    state.search = '';
    els.search.value = '';
    state.sort = { col: -1, dir: 1 };
    els.btnReset.classList.add('hidden');
    renderTable();
  });

  els.head.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-col]');
    if (!th) return;
    if (!state.full.data) return; // sorting requires full data
    const col = parseInt(th.dataset.col, 10);
    if (state.sort.col === col) {
      state.sort.dir = -state.sort.dir;
    } else {
      state.sort = { col, dir: 1 };
    }
    renderTable();
  });

  els.body.addEventListener('click', (e) => {
    const td = e.target.closest('td[data-global]');
    if (!td) return;
    document.querySelectorAll('#data-table td.selected').forEach((el) => el.classList.remove('selected'));
    td.classList.add('selected');
    const row = parseInt(td.dataset.global, 10);
    const col = parseInt(td.dataset.col, 10);
    const src = activeRows();
    const localRow = row - src.offset;
    if (localRow >= 0 && localRow < src.rows) {
      const v = cellAt(src, localRow, col);
      const isInt = typeof v === 'number' && isIntCol(col);
      els.statusRight.textContent = `[row ${row + 1}, col ${col}] ${colName(col)} = ${typeof v === 'number' ? formatCell(v, isIntCol(col)) : v} (${isInt ? 'int' : 'float'})`;
    }
  });

  /* ---------------- helpers ---------------- */

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }
})();
