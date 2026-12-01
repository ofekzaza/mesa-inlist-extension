/**
 * Tiny diagnostic logger for the HDF5 viewer.
 *
 * Appends to a log file in the OS temp dir so issues can be inspected even
 * when the extension output channel is not visible. Harmless in production.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const LOG_FILE = path.join(os.tmpdir(), 'mesa-h5-viewer.log');

export function diag(msg: string): void {
  try {
    fs.appendFileSync(
      LOG_FILE,
      `[${new Date().toISOString()}] ${msg}\n`,
      'utf8'
    );
  } catch {
    /* never throw from diagnostics */
  }
}
