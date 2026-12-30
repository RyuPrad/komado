// These adapters only describe and edit config text. No shells are involved in
// applying a binding, and the user can review the exact command before setup.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { applyEdits, modify, parse, parseTree, findNodeAtLocation } from 'jsonc-parser';
import { sanitizeTerminalText } from '../lib/text.js';

export const terminals = ['auto', 'windows-terminal', 'tmux', 'kitty', 'wezterm', 'manual'];
export const agents = ['codex', 'claude'];
const wtId = 'User.KomadoCompanion';
const win = process.platform === 'win32';
const firstExisting = (...files) => files.find(f => f && fs.existsSync(f)) || files[0];
const quote = x => "'" + x.replaceAll("'", "'\\''") + "'";
const powershell = x => "'" + x.replaceAll("'", "''") + "'";

function onPath(name) {
  const extensions = win ? ['.exe', '.cmd', '.bat'] : [''];
  return (process.env.PATH || '').split(path.delimiter).some(dir => dir && extensions.some(ext => {
    try {
      const file = path.join(dir, name + ext);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  }));
}

export function detectIntegrations() {
  const env = process.env;
  let terminal = 'manual';
  if (env.TMUX) terminal = 'tmux';
  else if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty') terminal = 'kitty';
  else if (env.WEZTERM_PANE || env.TERM_PROGRAM === 'WezTerm') terminal = 'wezterm';
  else if (env.WT_SESSION || (env.WSL_DISTRO_NAME && !env.TERM_PROGRAM && onPath('wt.exe'))) {
    terminal = 'windows-terminal';
  }
  return { terminal, agents: agents.filter(onPath) };
}

// Windows Terminal is a Windows app even if both CLIs are running in WSL.
function windowsSettings() {
  if (process.env.KOMADO_WT_SETTINGS) return path.resolve(process.env.KOMADO_WT_SETTINGS);
  let local = process.env.LOCALAPPDATA;
  if (!win && process.env.WSL_DISTRO_NAME) {
    const read = (cmd, args) => execFileSync(cmd, args, {
      encoding: 'utf8', timeout: 3500, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    local = read('wslpath', ['-u', read('cmd.exe', ['/d', '/c', 'echo', '%LOCALAPPDATA%'])]);
  }
  if (!local || !path.isAbsolute(local)) throw Error('Set KOMADO_WT_SETTINGS to the Windows Terminal settings.json path.');
  return firstExisting(
    path.join(local, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(local, 'Microsoft', 'Windows Terminal', 'settings.json'),
    path.join(local, 'Packages', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
  );
}

export function configPath(name) {
  const home = os.homedir();
  const env = process.env;
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  switch (name) {
    case 'windows-terminal': return windowsSettings();
    case 'tmux': return firstExisting(path.join(home, '.tmux.conf'), path.join(xdg, 'tmux', 'tmux.conf'));
    case 'kitty': return path.join(env.KITTY_CONFIG_DIRECTORY || path.join(xdg, 'kitty'), 'kitty.conf');
    case 'wezterm': return env.WEZTERM_CONFIG_FILE || firstExisting(path.join(xdg, 'wezterm', 'wezterm.lua'), path.join(home, '.wezterm.lua'));
    case 'codex': return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'hooks.json');
    case 'claude': return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
    default: throw Error('Unknown integration.');
  }
}

export function shortcutFor(name, shortcut) {
  if (typeof shortcut !== 'string') throw Error('Expected a shortcut such as ctrl+alt+k.');
  if (name === 'tmux' && /^prefix\+[a-z0-9]$/i.test(shortcut)) return 'prefix+' + shortcut.at(-1);
  const parts = shortcut.toLowerCase().split('+');
  const key = parts.pop();
  if (!/^[a-z0-9]$/.test(key) || !parts.length || new Set(parts).size !== parts.length ||
    !parts.every(p => ['ctrl', 'alt', 'shift'].includes(p)) || parts.every(p => p === 'shift')) {
    throw Error('Use a shortcut such as ctrl+alt+k, or prefix+K in tmux.');
  }
  if (name === 'tmux' && parts.includes('shift') && /\d/.test(key)) {
    throw Error('For tmux shortcuts with Shift use a letter, or choose a prefix key such as prefix+7.');
  }
  return [...['ctrl', 'alt', 'shift'].filter(p => parts.includes(p)), key].join('+');
}

// Only an implicit default becomes prefix+K. Older versions also stored
// ctrl+alt+k for that prefix binding, so consult the installed entry before
// interpreting it as an explicit, unprefixed Ctrl+Alt+K.
export function savedShortcut(terminal, shortcut, managed = []) {
  const fallback = terminal === 'tmux' ? 'prefix+K' : 'ctrl+alt+k';
  if (terminal === 'tmux' && shortcut === 'ctrl+alt+k') {
    const binding = Array.isArray(managed) && managed.find(m => m?.name === 'tmux')?.entry;
    if (typeof binding !== 'string' || !binding.startsWith('bind-key -n C-M-k ')) return fallback;
  }
  try { return shortcutFor(terminal, shortcut); }
  catch { return fallback; } // e.g. switching from prefix+J to Kitty
}

// Use the installed binding when a reader starts in a different terminal
// from the one where the automatic setup ran.
export function launchSettings(cfg, detected) {
  const records = Array.isArray(cfg.companionManaged) ? cfg.companionManaged : [];
  const managed = records.find(entry => terminals.includes(entry?.name));
  const terminal = cfg.companionTerminal === 'auto'
    ? managed?.name || (detected ?? detectIntegrations()).terminal
    : cfg.companionTerminal;
  const shortcut = savedShortcut(terminal, cfg.companionShortcut, records);
  return { terminal, shortcut };
}

function hookEntry(name, argv) {
  const command = win
    ? '& ' + argv.map(powershell).join(' ')
    : argv.map(quote).join(' ');
  const handler = { type: 'command', command: command + ' companion hook ' + name, timeout: 3 };
  // An alert is observational. In particular, Claude on Windows without Git
  // Bash can otherwise block tool use if a hook times out or fails to start.
  if (win && name === 'claude') {
    handler.onFailure = 'continue';
    handler.shell = 'powershell';
  }
  const hooks = {};
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd']) {
    hooks[event] = [{ hooks: [handler] }];
  }
  hooks.PreToolUse = [{ matcher: '^(AskUserQuestion|request_user_input|request_user_input_async)$', hooks: [handler] }];
  if (name === 'claude') {
    hooks.Notification = [{ matcher: '^(permission_prompt|elicitation_dialog|elicitation_url_dialog)$', hooks: [handler] }];
  }
  return { hooks };
}

export function windowsCommand(argv, distro = !win && process.env.WSL_DISTRO_NAME) {
  // wsl.exe splits its own options on whitespace and retains quote marks.
  // Quoting --distribution sends it to Bash as the command (exit 127).
  // Only the program and its arguments after --exec use Windows quoting.
  if (distro && (/[\s"%]/.test(distro) || sanitizeTerminalText(distro) !== distro)) {
    throw Error('This WSL distribution name requires a manual split. Open a pane and run komado companion.');
  }
  const command = argv.map(arg => {
    if (/["%]/.test(arg) || sanitizeTerminalText(arg) !== arg) {
      throw Error('Use a manual pane for paths containing double quotes, percent signs or control characters.');
    }
    return distro && !/\s/.test(arg) ? arg : '"' + arg + '"';
  }).join(' ');
  return distro ? 'wsl.exe --distribution ' + distro + ' --exec ' + command : command;
}

export function integrationEntry(name, { width, shortcut }) {
  const argv = [process.execPath, fileURLToPath(new URL('../cli.js', import.meta.url))];
  if (argv.some(arg => sanitizeTerminalText(arg) !== arg)) throw Error('Invalid installation path.');
  if (agents.includes(name)) return hookEntry(name, argv);
  argv.push('companion');
  const keys = shortcutFor(name, shortcut);
  const mods = keys.split('+').slice(0, -1);
  const key = keys.at(-1);
  if (name === 'windows-terminal') {
    const command = { action: 'splitPane', split: 'right', size: width / 100, commandline: windowsCommand(argv) };
    return {
      actions: [{ id: wtId, name: 'Read with Komado', command }],
      keybindings: [{ id: wtId, keys }],
    };
  }
  if (name === 'tmux') {
    const prefix = mods[0] === 'prefix';
    const mapped = prefix ? key : (mods.includes('ctrl') ? 'C-' : '') +
      (mods.includes('alt') ? 'M-' : '') + (mods.includes('shift') ? key.toUpperCase() : key);
    // With multiple argv entries tmux execs directly. Escape tmux's own
    // double-quoted string syntax independently from POSIX shell quoting.
    const args = argv.map(x => '"' + x.replace(/["$\\]/g, '\\$&') + '"').join(' ');
    return 'bind-key ' + (prefix ? '' : '-n ') + mapped + ' split-window -h -l ' + width + '% ' + args;
  }
  if (name === 'kitty') {
    return 'map ' + keys + ' combine : goto_layout splits : launch --location=vsplit --bias=' + width + ' ' + argv.map(quote).join(' ');
  }
  if (name === 'wezterm') {
    return [
      'local komadoKeys = config.keys or {}',
      'table.insert(komadoKeys, { key = "' + key + '", mods = "' + mods.join('|').toUpperCase() + '",',
      '  action = require("wezterm").action.SplitPane { direction = "Right", size = { Percent = ' + width + ' },',
      '    command = { args = { ' + argv.map(x => JSON.stringify(x)).join(', ') + ' } } } })',
      'config.keys = komadoKeys',
    ].join('\n');
  }
  throw Error('Unknown terminal.');
}

const normalizeKeys = value => String(value).toLowerCase().replace('control+', 'ctrl+').split('+').sort().join('+');
function conflict() { throw Error('Shortcut already used or Komado entry edited. Check the file or choose a different shortcut.'); }

// Compare the effective table and key rather than the first word after
// "bind". In particular, -r changes repeat behavior, -N consumes a note,
// and -n selects the same table as -T root. Never execute a user's config.
function tmuxBinding(line) {
  if (!/^\s*bind(?:-key)?\s/.test(line)) return null;
  const words = line.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g)
    .slice(1).map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
  const ambiguous = () => { throw Error('Ambiguous tmux binding. Check the key table and add the snippet manually.'); };
  let table = 'prefix';
  while (words[0]?.startsWith('-') && words[0] !== '-') {
    const flags = words.shift().slice(1);
    if (flags === '-') break;
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i];
      if (flag === 'r') continue;
      if (flag === 'n') table = 'root';
      else if (flag === 'N' || flag === 'T') {
        const value = flags.slice(i + 1) || words.shift();
        if (flag === 'T') table = value;
        break;
      } else ambiguous();
    }
  }
  let key = words.shift();
  if (!table || !key || /\$/.test(table) || /^\$\w|^\$\{/.test(key)) ambiguous();
  // tmux treats ^j and C-j as the same key, and accepts either modifier order.
  key = key.replace(/^\^([a-z0-9])$/i, 'C-$1').replace(/^M-C-/i, 'C-M-');
  return table + ' ' + key.replace(/^(?:[cm]-)+/i, mods => mods.toUpperCase());
}

// A physical line can contain several commands. Quoted separators and text
// inside comments are not additional bindings.
function* tmuxCommands(text) {
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    if (!/\bbind(?:-key)?\s/.test(line)) continue;
    let start = 0;
    for (const { 0: token, index } of line.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|\\.|;|#(?!\{)/g)) {
      if (token === '#' && (!index || /\s/.test(line[index - 1]))) {
        yield line.slice(start, index);
        start = line.length;
        break;
      }
      if (token !== ';') continue;
      yield line.slice(start, index);
      start = index + 1;
    }
    yield line.slice(start);
  }
}

// source-file adds/replaces bindings but does not unload removed lines.
// Only suggest unbinding the exact key from a previously generated command.
export function retiredTmuxKey(old, next) {
  const generated = /^bind-key (-n )?((?:C-)?(?:M-)?[a-zA-Z0-9]) split-window /;
  const prior = generated.exec(old);
  if (!prior || prior[0] === generated.exec(next)?.[0]) return null;
  return 'tmux unbind-key -T ' + (prior[1] ? 'root ' : 'prefix ') + prior[2];
}

function editText(name, input, old, entry) {
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  const prefix = name === 'wezterm' ? '--' : '#';
  const marker = prefix + ' BEGIN Komado companion';
  const block = body => [marker, body, prefix + ' END Komado companion', ''].join('\n').replaceAll('\n', eol);
  let text = input;
  if (old && text.includes(block(old))) text = text.replace(block(old), '');
  if (text.includes(marker)) conflict();
  if (!entry) return text;
  if (name === 'wezterm') {
    // Lua is executable. Only splice before a simple final return, never try
    // to parse a general Lua program or rewrite an existing key table.
    if (!text.trim()) text = 'local config = {}' + eol + 'return config' + eol;
    const match = /^return[ \t]+config[ \t]*\s*$/m.exec(text);
    if (!match || text.slice(match.index + match[0].length).trim() || /\bkeys\b/.test(text) ||
      !/\blocal\s+config\s*=/.test(text)) throw Error('Custom WezTerm Lua. Add the block manually before returning your config.');
    return text.slice(0, match.index) + block(entry) + text.slice(match.index);
  }
  if (name === 'tmux') {
    const binding = tmuxBinding(entry);
    for (const line of tmuxCommands(text)) {
      if (tmuxBinding(line) === binding) conflict();
    }
  } else {
    const binding = normalizeKeys(entry.split(' ')[1]);
    for (const line of text.split(/\r?\n/)) {
      const existing = line.match(/^\s*map\s+(\S+)/)?.[1];
      if (existing && normalizeKeys(existing) === binding) conflict();
    }
  }
  return text + (text && !text.endsWith('\n') ? eol : '') + block(entry);
}

function parseObject(text, jsonc) {
  const errors = [];
  const object = parse(text, errors, { allowTrailingComma: jsonc, disallowComments: !jsonc });
  if (errors.length || !object || Array.isArray(object) || typeof object !== 'object') throw Error('Expected a valid settings object.');
  return object;
}

// Inspect only the managed fragment. User additions and reordering unrelated
// settings should not mark a working binding or hook as stale.
export function checkManagedEntry(name, input, entry) {
  const missing = 'entry missing or changed';
  const wt = name === 'windows-terminal';
  if (!wt && !agents.includes(name)) {
    const marker = name === 'wezterm' ? '--' : '#';
    const block = [marker + ' BEGIN Komado companion', entry, marker + ' END Komado companion'].join('\n');
    if (!input.replaceAll('\r\n', '\n').includes(block)) return missing;
  } else {
    let object;
    try { object = parseObject(input.replace(/^\ufeff/, ''), wt); }
    catch { return 'invalid settings JSON'; }
    if (!wt && object.disableAllHooks === true) return 'hooks disabled';
    const installed = wt ? object : object.hooks;
    for (const [field, [expected]] of Object.entries(wt ? entry : entry.hooks)) {
      if (!installed?.[field]?.some?.(item => equal(item, expected))) return missing;
    }
  }
  // Detect a later conflicting binding even if our own is still present.
  try { editIntegration(name, input, entry, entry, new Set()); }
  catch { return 'conflicting or unsupported settings'; }
  return null;
}

// Edit individual array entries. Other actions, hooks, keybindings and
// comments are user-owned, including additions made since the last setup.
function editJson(name, input, old, entry, created) {
  const wt = name === 'windows-terminal';
  const bom = input.startsWith('\ufeff') ? '\ufeff' : '';
  let text = input.slice(bom.length).trim() ? input.slice(bom.length) : '{}\n';
  const options = { formattingOptions: { insertSpaces: true, tabSize: wt ? 4 : 2, eol: text.includes('\r\n') ? '\r\n' : '\n' } };
  const obj = parseObject(text, wt);
  if (!wt && obj.hooks !== undefined && (!obj.hooks || Array.isArray(obj.hooks) || typeof obj.hooks !== 'object')) {
    throw Error('Invalid hooks config.');
  }
  if (entry && obj.disableAllHooks === true) throw Error('All hooks disabled. Enable hooks in the agent first.');
  const prev = wt ? old : old?.hooks;
  const next = wt ? entry : entry?.hooks;
  const lists = wt ? obj : obj.hooks || {};
  if (entry && !wt && !obj.hooks) created.add('hooks');
  for (const field of new Set([...Object.keys(prev || {}), ...Object.keys(next || {})])) {
    const loc = wt ? [field] : ['hooks', field];
    if (lists[field] !== undefined && !Array.isArray(lists[field])) throw Error('Expected an array in ' + field + '.');
    const list = lists[field] || [];
    const want = next?.[field]?.[0];
    const index = list.findIndex(item => prev?.[field] && equal(item, prev[field][0]));
    for (const [i, item] of list.entries()) {
      if (i === index) continue;
      if (wt) {
        const keys = [item?.keys].flat();
        if (item?.id === wtId || (entry && keys.some(k => normalizeKeys(k) === normalizeKeys(entry.keybindings[0].keys)))) conflict();
      } else if (Array.isArray(item?.hooks) && item.hooks.some(h => h?.command?.endsWith?.(' companion hook ' + name))) conflict();
    }
    if ((index < 0 && !want) || (index >= 0 && equal(list[index], want))) continue;
    if (!wt && want && !lists[field]) created.add(field);
    if (!wt && !want && list.length === 1 && created.has(field)) {
      text = applyEdits(text, modify(text, loc, undefined, options));
      continue;
    }
    if (!want) {
      // jsonc-parser's array removal may eat a trailing comment/comma. Remove
      // just the entry and its separator, retaining surrounding trivia.
      const node = findNodeAtLocation(parseTree(text), loc);
      const item = node.children[index];
      const end = item.offset + item.length;
      const left = node.children[index - 1];
      let lo = item.offset, hi = end;
      const comma = text.slice(end).match(/^\s*,/);
      if (comma) hi += comma[0].length;
      else if (left) {
        const leftEnd = left.offset + left.length;
        const sep = text.slice(leftEnd, lo).match(/^\s*,\s*$/);
        if (!sep) throw Error('Comment next to the Komado binding. Remove it manually.');
        lo = leftEnd;
      }
      text = text.slice(0, lo) + text.slice(hi);
    } else {
      text = applyEdits(text, modify(text, [...loc, index], want, options));
    }
  }
  const result = parseObject(text, wt);
  if (!wt && !entry && created.has('hooks') && result.hooks && !Object.keys(result.hooks).length) {
    text = applyEdits(text, modify(text, ['hooks'], undefined, options));
    parseObject(text, wt);
  }
  return bom + text;
}

export function editIntegration(name, input, old, entry, created) {
  return name === 'windows-terminal' || agents.includes(name)
    ? editJson(name, input, old, entry, created)
    : editText(name, input, old, entry);
}
