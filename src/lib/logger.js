import fs from 'node:fs';
import { paths } from '../config.js';

// A TUI owns stdout - console.log would corrupt the Ink render. So debug output
// goes to a file, only when KOMADO_DEBUG is set. Tail it with:
//   tail -f ~/.komado/komado.log
const enabled = !!process.env.KOMADO_DEBUG;
let stream = null;

function out() {
  if (!enabled) return null;
  if (!stream) {
    try {
      fs.mkdirSync(paths.home, { recursive: true });
      stream = fs.createWriteStream(paths.logFile, { flags: 'a' });
      // File errors (e.g. a read-only home) arrive asynchronously.
      stream.on('error', () => { stream = null; });
    } catch {
      stream = null;
    }
  }
  return stream;
}

function fmt(arg) {
  if (typeof arg === 'string') return arg;
  // JSON.parse diagnostics can quote arbitrary fragments of a file or response.
  if (arg instanceof SyntaxError) return 'SyntaxError';
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try { return JSON.stringify(arg); } catch { return String(arg); }
}

function write(level, args) {
  const s = out();
  if (!s) return;
  s.write(`[${new Date().toISOString()}] ${level} ${args.map(fmt).join(' ')}\n`);
}

export const logger = {
  enabled,
  debug: (...a) => write('DEBUG', a),
  info: (...a) => write('INFO', a),
  warn: (...a) => write('WARN', a),
  error: (...a) => write('ERROR', a),
};
