/**
 * HDF5 reading layer for the MESA Inlist extension's table viewer.
 *
 * Uses the vendored h5wasm build (lib/h5wasm/ - ESM, wasm embedded in the
 * JS, no native bindings). The module is loaded with a runtime `import()`
 * because the extension compiles to CommonJS while h5wasm is ESM-only.
 */

import * as path from 'path';

/** Any h5wasm module shape we rely on (kept loose - no @types available). */
export interface H5WasmModule {
  ready: Promise<unknown>;
  File: new (filename: string, mode?: string) => H5FileHandle;
  Group: new (file_id: unknown, p: string) => unknown;
  Dataset: new (file_id: unknown, p: string) => unknown;
}

/** Minimal structural view of h5wasm's File/Group/Dataset objects. */
export interface H5FileHandle {
  keys(): string[];
  get(name: string): H5GroupHandle | H5DatasetHandle;
  attrs: Record<string, H5AttributeHandle>;
  close(): void;
}

export interface H5GroupHandle {
  keys(): string[];
  get(name: string): H5GroupHandle | H5DatasetHandle;
  attrs: Record<string, H5AttributeHandle>;
}

export interface H5DatasetHandle {
  type: string;
  shape: number[] | null;
  dtype: string;
  chunks: number[] | null;
  value: Float64Array | string[] | number[];
  slice(ranges: Array<[number, number]>): Float64Array;
  attrs: Record<string, H5AttributeHandle>;
}

export interface H5AttributeHandle {
  value: unknown;
  name: string;
}

let modulePromise: Promise<H5WasmModule> | null = null;

/** Load the vendored h5wasm (cached). */
export function loadH5Wasm(): Promise<H5WasmModule> {
  if (!modulePromise) {
    // `new Function('s', 'return import(s)')` avoids TypeScript compiling the
    // dynamic import into require(), which cannot load the ESM-only package.
    const dynamicImport = new Function('specifier', 'return import(specifier)') as (
      s: string
    ) => Promise<any>;
    const entry = path.join(__dirname, '..', '..', 'lib', 'h5wasm', 'hdf5_hl.js');
    modulePromise = dynamicImport(entry).then((m: any) =>
      m.ready.then(() => m as H5WasmModule)
    );
  }
  return modulePromise;
}

/** A single attribute, already normalized to JSON-safe display values. */
export interface H5AttrInfo {
  name: string;
  value: unknown; // JSON-safe value
  text: string; // value formatted for display
}

/** One node in the HDF5 object tree. */
export interface H5NodeInfo {
  path: string;
  name: string;
  kind: 'group' | 'dataset' | 'other';
  children?: H5NodeInfo[];
  /** Datasets only: */
  shape?: number[];
  dtype?: string;
  chunks?: number[] | null;
  /** Datasets with a 1-D string payload (e.g. column_names). */
  isStringTable?: boolean;
}

/** A page of a dataset, table-ready. */
export interface H5DatasetPage {
  cols: number;
  rows: number;
  names: string[];
  isInt: boolean[];
  totalRows: number;
  /** Row-major flat values (rows*cols). Transferred by reference. */
  values: Float64Array;
  /** String-valued datasets (rows×1): raw strings. */
  strings?: string[];
}

const INT_DTYPE_RE = /^[<>=]?[iu]\d*$/;

function dtypeIsInt(dtype: string): boolean {
  return INT_DTYPE_RE.test(dtype);
}

function attrText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Float64Array || value instanceof Float32Array || Array.isArray(value)) {
    const arr = Array.from(value as ArrayLike<unknown>);
    return '[' + arr.map((v) => attrText(v)).slice(0, 20).join(', ') + (arr.length > 20 ? ', …' : '') + ']';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function attrsToInfos(attrs: Record<string, H5AttributeHandle>): H5AttrInfo[] {
  const out: H5AttrInfo[] = [];
  for (const name of Object.keys(attrs)) {
    let raw: unknown;
    try {
      raw = attrs[name]?.value;
    } catch {
      raw = undefined;
    }
    let value: unknown = raw;
    // Uint8Array (bytes) -> string
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'length' in raw && !(raw instanceof Float64Array) && !(raw instanceof Float32Array)) {
      try {
        const u8 = raw as Uint8Array;
        value = new TextDecoder().decode(u8);
      } catch {
        value = raw;
      }
    }
    out.push({ name, value, text: attrText(value) });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Wraps an open h5wasm file and exposes the small surface the viewer needs.
 */
export class H5Reader {
  private handle: H5FileHandle;
  private structureCache: H5NodeInfo[] | null = null;

  private constructor(handle: H5FileHandle) {
    this.handle = handle;
  }

  static async open(filename: string): Promise<H5Reader> {
    const mod = await loadH5Wasm();
    const handle = new mod.File(filename, 'r');
    return new H5Reader(handle);
  }

  close(): void {
    try {
      this.handle.close();
    } catch {
      /* already closed */
    }
  }

  /** Recursively walk groups/datasets. */
  getStructure(): H5NodeInfo[] {
    if (this.structureCache) return this.structureCache;
    const walk = (h: H5GroupHandle | H5FileHandle, prefix: string): H5NodeInfo[] => {
      const nodes: H5NodeInfo[] = [];
      const names = safeKeys(h);
      for (const name of names) {
        const childPath = prefix === '/' ? '/' + name : prefix + '/' + name;
        let item: H5GroupHandle | H5DatasetHandle;
        try {
          item = h.get(name);
        } catch {
          nodes.push({ path: childPath, name, kind: 'other' });
          continue;
        }
        const isDataset = item && typeof (item as H5DatasetHandle).slice === 'function' &&
          (item as H5DatasetHandle).type === 'Dataset';
        if (isDataset) {
          const ds = item as H5DatasetHandle;
          const shape = Array.isArray(ds.shape) ? ds.shape.map(Number) : [];
          const node: H5NodeInfo = {
            path: childPath,
            name,
            kind: 'dataset',
            shape,
            dtype: ds.dtype || '',
            chunks: ds.chunks ? Array.from(ds.chunks).map(Number) : null,
          };
          nodes.push(node);
        } else {
          const g = item as H5GroupHandle;
          nodes.push({ path: childPath, name, kind: 'group', children: walk(g, childPath) });
        }
      }
      nodes.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return nodes;
    };
    this.structureCache = walk(this.handle, '/');
    return this.structureCache;
  }

  getAttributes(): H5AttrInfo[] {
    return attrsToInfos(this.handle.attrs);
  }

  /** Attributes of a group/dataset node, if any. */
  getNodeAttributes(nodePath: string): H5AttrInfo[] {
    try {
      if (nodePath === '/') return this.getAttributes();
      const item = this.handle.get(nodePath) as H5GroupHandle | H5DatasetHandle;
      return attrsToInfos(item.attrs);
    } catch {
      return [];
    }
  }

  /**
   * Whether a dataset looks like a MESA history/profile table
   * (has column_names + data + column_is_int siblings).
   */
  isMesaLog(nodePath: string): boolean {
    const names = safeKeys(this.handle);
    return (
      names.includes('data') &&
      names.includes('column_names') &&
      names.includes('column_is_int')
    );
  }

  /** Get the MESA log column names / int flags, if present. */
  getMesaColumns(): { names: string[]; isInt: boolean[] } | null {
    const names = safeKeys(this.handle);
    if (!names.includes('column_names')) return null;
    try {
      const cn = this.handle.get('column_names') as H5DatasetHandle;
      const rawNames = cn.value as Array<string | Uint8Array>;
      const colNames = rawNames.map((n) => (typeof n === 'string' ? n : new TextDecoder().decode(n)));
      let isInt: boolean[] = [];
      if (names.includes('column_is_int')) {
        const ci = this.handle.get('column_is_int') as H5DatasetHandle;
        isInt = Array.from(ci.value as ArrayLike<number>).map((v) => v !== 0);
      }
      return { names: colNames, isInt };
    } catch {
      return null;
    }
  }

  /**
   * Read `limit` rows starting at `offset` of a 2-D dataset. Datasets with
   * more than 2 dimensions are read as a flat 2-D table: dim0 = rows,
   * product of the remaining dims = columns.
   */
  readPage(nodePath: string, offset: number, limit: number): H5DatasetPage {
    const ds = this.handle.get(nodePath) as H5DatasetHandle;
    const shape = (Array.isArray(ds.shape) ? ds.shape.map(Number) : [0]) as number[];
    const totalRows = shape[0] || 0;
    const cols = shape.length >= 2 ? shape.slice(1).reduce((a, b) => a * b, 1) : 1;
    const n = Math.min(limit, Math.max(0, totalRows - offset));

    const mesa = this.isMesaLog(nodePath) && nodePath === '/' + 'data' ? this.getMesaColumns() : null;

    let names: string[];
    let isInt: boolean[];
    if (mesa && nodePath === '/' + 'data') {
      names = mesa.names;
      isInt = mesa.isInt;
    } else {
      names = Array.from({ length: cols }, (_, i) => `col ${i}`);
      const intDtype = dtypeIsInt(ds.dtype);
      isInt = names.map(() => intDtype);
    }

    let values: Float64Array;
    let strings: string[] | undefined;
    const dt = ds.dtype || '';
    const isStringData =
      dt.startsWith('S') || dt.startsWith('U') ||
      (Array.isArray(ds.value) && typeof ds.value[0] === 'string');

    if (isStringData) {
      const full = ds.value as string[] | Uint8Array[];
      const start = Math.min(offset, full.length);
      const end = Math.min(start + n, full.length);
      strings = Array.from({ length: end - start }, (_, i) =>
        typeof full[start + i] === 'string'
          ? (full[start + i] as string)
          : new TextDecoder().decode(full[start + i] as Uint8Array)
      );
      values = new Float64Array(strings.length);
      names = ['value'];
      isInt = [false];
    } else if (shape.length === 1) {
      // 1-D numeric dataset -> single column
      const full = ds.value as Float64Array;
      values = new Float64Array(Math.min(n, full.length));
      for (let i = 0; i < values.length; i++) values[i] = full[offset + i];
    } else if (shape.length === 2) {
      values = n > 0 ? ds.slice([[offset, offset + n]]) : new Float64Array(0);
    } else {
      // ndim > 2: read whole dataset (bounded by caller threshold)
      const full = ds.value as Float64Array;
      values = new Float64Array(Math.min(n, Math.floor(full.length / cols)) * cols);
      for (let i = 0; i < values.length; i++) values[i] = full[offset * cols + i];
    }

    return {
      cols: Math.min(cols, names.length),
      rows: strings ? strings.length : n,
      names,
      isInt,
      totalRows: strings ? strings.length : totalRows,
      values,
      strings,
    };
  }

  /** Verify a node path resolves to a dataset. */
  isDataset(nodePath: string): boolean {
    try {
      const item = this.handle.get(nodePath) as H5DatasetHandle;
      return item && item.type === 'Dataset';
    } catch {
      return false;
    }
  }
}

function safeKeys(h: { keys(): string[] }): string[] {
  try {
    return h.keys();
  } catch {
    return [];
  }
}
