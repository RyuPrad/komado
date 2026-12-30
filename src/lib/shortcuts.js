// Bind actions, not escape sequences. The Ink and raw input paths meet here.
// Only actions that can be active together compete for the same key.
const MENU = ['home', 'settings', 'search', 'library', 'manga', 'continue', 'shortcuts'];
const READ = ['cell', 'pixel'];
const ALL = [...MENU, ...READ];

export const bindings = [
  ['back', 'Back', ALL, ['Esc']],
  ['quit', 'Quit (leave pixel viewer)', ALL, ['q']],
  ['help', 'How to use Komado', ALL, ['?']],
  ['alerts', 'Recent agent alerts', ALL, ['i']],
  ['up', 'Move up', MENU, ['Up', 'k']],
  ['down', 'Move down', MENU, ['Down', 'j']],
  ['select', 'Open or change', MENU, ['Enter']],
  ['first', 'First item', MENU, ['g']],
  ['last', 'Last item', MENU, ['G']],
  ['prevList', 'Previous list page', MENU, ['PgUp']],
  ['nextList', 'Next list page', MENU, ['PgDn']],
  ['search', 'Edit search', ['search'], ['/']],
  ['retry', 'Retry loading', ['search', 'library'], ['r']],
  ['resume', 'Resume chapter', ['manga'], ['r']],
  ['removePath', 'Remove library path', ['settings'], ['d']],
  ['nextPage', 'Next page', READ, ['Right', 'd'], ['Right', 'l']],
  ['prevPage', 'Previous page', READ, ['Left', 'a'], ['Left', 'h']],
  ['scrollDown', 'Scroll down', READ, ['Down', 'j']],
  ['scrollUp', 'Scroll up', READ, ['Up', 'k']],
  ['pageDown', 'Page down', READ, ['PgDn']],
  ['pageUp', 'Page up', READ, ['PgUp']],
  ['readThrough', 'Scroll or turn page', READ, ['Space']],
  ['top', 'Top of page', READ, ['g']],
  ['bottom', 'Bottom of page', READ, ['G']],
  ['nextChapter', 'Next chapter', READ, ['n', 'N']],
  ['prevChapter', 'Previous chapter', READ, ['p', 'P']],
  ['fit', 'Toggle page fit', READ, ['f']],
  ['renderer', 'Change cell renderer', ['cell'], ['r']],
].map(([id, label, scopes, keys, cellKeys]) => ({ id, label, scopes, keys, cellKeys }));

const byId = new Map(bindings.map((b) => [b.id, b]));
const sequences = new Map([
  ['\r', 'Enter'], ['\x1b', 'Esc'], ['\t', 'Tab'], [' ', 'Space'],
  ['\x1b[5~', 'PgUp'], ['\x1b[6~', 'PgDn'],
  ...['Up', 'Down', 'Right', 'Left'].flatMap((key, i) =>
    ['[', 'O'].map(prefix => ['\x1b' + prefix + 'ABCD'[i], key])),
]);
export const namedKeys = [...new Set(sequences.values())];
const printable = key => typeof key === 'string' && /^[!-~]$/.test(key);
export const validKey = key => printable(key) || namedKeys.includes(key);

export function rawKey(token) {
  return sequences.get(token) || (printable(token) ? token : null);
}

export function inkKey(input, key) {
  if (key.ctrl) return null;
  if (key.escape) return 'Esc';
  if (key.meta) return null;
  if (key.return) return 'Enter';
  if (key.tab && !key.shift) return 'Tab';
  for (const name of ['up', 'down', 'left', 'right']) {
    if (key[name + 'Arrow']) return name[0].toUpperCase() + name.slice(1);
  }
  if (key.pageUp) return 'PgUp';
  if (key.pageDown) return 'PgDn';
  return rawKey(input);
}

export function keysFor(id, cfg, scope) {
  const binding = byId.get(id);
  if (!binding) return [];
  const custom = cfg?.shortcuts?.[id];
  if (Array.isArray(custom) && custom.length && custom.length <= 2 && custom.every(validKey)) return custom;
  return (scope === 'cell' && binding.cellKeys) || binding.keys;
}

export function keyLabel(id, cfg, scope, primary = false) {
  const keys = keysFor(id, cfg, scope);
  return primary ? keys[0] : keys.join('/');
}

export function actionFor(scope, key, cfg) {
  if (!key) return null;
  const action = bindings.find(b => b.scopes.includes(scope) && keysFor(b.id, cfg, scope).includes(key))?.id;
  return scope === 'pixel' && action === 'quit' ? 'back' : action || null;
}

// Resetting a single action can also introduce a collision with a custom key.
export function conflictFor(id, nextConfig) {
  const binding = byId.get(id);
  for (const scope of binding.scopes) {
    const keys = keysFor(id, nextConfig, scope);
    if (keys.length === 2 && keys[0] === keys[1]) return 'Choose two different keys.';
    for (const other of bindings) {
      if (other.id === id || !other.scopes.includes(scope)) continue;
      const collision = keys.find(k => keysFor(other.id, nextConfig, scope).includes(k));
      if (collision) return `${collision} is assigned to ${other.label} (${scope}).`;
    }
  }
  return '';
}

export function helpLines(scope, cfg) {
  const reader = READ.includes(scope);
  const lines = bindings.filter(b => b.scopes.includes(scope)).map(b => {
    const label = b.id === 'quit' ? (scope === 'pixel' ? 'Leave reader' : 'Quit Komado') : b.label;
    return `${keyLabel(b.id, cfg, scope).padEnd(10)} ${label}`;
  });
  if (reader && process.env.KOMADO_NO_MOUSE !== '1') {
    if (cfg?.clickToAdvance !== false) lines.unshift('Left click  Next page, even mid-scroll');
    if (cfg?.wheelScroll !== false) lines.unshift('Wheel       Scroll vertically');
  }
  return lines;
}
