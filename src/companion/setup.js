import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { parseArgs, isDeepStrictEqual as equal } from 'node:util';
import { DEFAULT_CONFIG, paths } from '../config.js';
import { eventStamp, hasRecentMonitor, pruneWorkingBadges } from './monitor.js';
import { getConfig, setConfig, isPersistenceDisabled } from '../state/store.js';
import { normalizeConfig } from '../state/preferences.js';
import { sanitizeTerminalText } from '../lib/text.js';
import {
  agents, terminals, configPath, detectIntegrations, integrationEntry, editIntegration, shortcutFor,
  savedShortcut, retiredTmuxKey, checkManagedEntry,
} from './integrations.js';

export { detectIntegrations };
export function hasIntegrations() {
  const records = getConfig().companionManaged ?? [];
  return !Array.isArray(records) || records.length > 0;
}

// The UI can still open when metadata is damaged. Never let setup or
// removal silently discard a record of a previously installed hook or key.
function managedRecords(config) {
  const records = config.companionManaged ?? [];
  const invalid = () => { throw Error('Invalid companion setup record. Check config.json.'); };
  if (!Array.isArray(records)) invalid();
  const seen = new Set();
  for (const record of records) {
    const { name, file, entry } = record ?? {};
    if (seen.has(name) || !file || typeof file !== 'string' || !entry) invalid();
    if (agents.includes(name)) {
      const hooks = entry.hooks;
      if (!hooks || !Object.keys(hooks).length || !Object.values(hooks).every(list =>
        Array.isArray(list) && list.length === 1 && Array.isArray(list[0]?.hooks))) invalid();
    } else if (name === 'windows-terminal') {
      if (!entry.actions?.[0] || !entry.keybindings?.[0]) invalid();
    } else if (!['kitty', 'tmux', 'wezterm'].includes(name) || typeof entry !== 'string') invalid();
    seen.add(name);
  }
  return records;
}

function read(file) {
  if (!path.isAbsolute(file)) throw Error('Expected an absolute settings path.');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) {
    throw Error('Linked, non-file or large config. Add the snippet manually.');
  }
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || text.includes('\0')) throw Error('Expected UTF-8 text.');
  return text;
}

function unchanged({ file, before }) {
  if (read(file) !== before) throw Error(file + ' changed after preview. Run setup again.');
}

// Rename and unlink use the parent's permissions on POSIX. Respect a
// read-only file even when the current process could replace it.
function requireWritable({ file, before }) {
  if (before === null) return;
  try {
    fs.accessSync(file, fs.constants.W_OK);
    if (process.platform === 'win32' || (fs.lstatSync(file).mode & 0o222)) return;
  } catch { /* report a consistent error across platforms */ }
  throw Error(file + ' is read-only or unavailable.');
}

function backup({ file, before }) {
  if (before === null) return;
  const stamp = new Date().toISOString().replaceAll(':', '-');
  fs.writeFileSync(file + '.before-' + stamp + '-' + randomUUID().slice(0, 8), before, {
    flag: 'wx', mode: 0o600,
  });
}

function replace(file, text) {
  if (text === null) return fs.unlinkSync(file);
  const tmp = file + '.komado-' + randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// All files are previewed together. A failed commit restores only files we
// wrote and only while they still contain the text we installed.
function commit(changes, settings, patch) {
  if (isPersistenceDisabled()) throw Error('Uninstall already started.');
  [settings, ...changes].forEach(unchanged);
  if (!changes.length && !patch) return;
  const done = [];
  function rollback(err) {
    const failed = [];
    for (const { file, before, after } of done.reverse()) {
      try {
        if (read(file) !== after) throw Error('File changed.');
        replace(file, before);
      } catch { failed.push(file); }
    }
    if (failed.length) throw Error(err.message + ' Check backups for ' + failed.join(', '));
  }
  // Recheck after acquiring the settings lock. A competing setup must
  // never observe partially applied hooks and save a different owner.
  setConfig(() => {
    unchanged(settings);
    if (patch) requireWritable(settings);
    changes.forEach(requireWritable);
    for (const change of changes) backup(change);
    if (patch) backup(settings);
    for (const change of changes) {
      unchanged(change);
      requireWritable(change);
      replace(change.file, change.after);
      done.push(change);
    }
    if (patch) unchanged(settings);
    return patch;
  }, { rollback });
  if (patch?.companionEventsSince === null) pruneWorkingBadges();
}

function preview(options, remove) {
  const config = getConfig();
  const settings = { file: paths.configFile, before: read(paths.configFile) };
  let data;
  try { data = JSON.parse(settings.before ?? '{}'); }
  catch { throw Error('Invalid Komado settings. Check config.json.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid Komado settings.');
  // Compare the same runtime views, including keys removed by another CLI.
  // commit() still checks the exact bytes against this preview.
  if (!equal(config, normalizeConfig(data))) throw Error('Komado settings changed. Reopen Komado.');
  const previous = managedRecords(config);
  const detected = detectIntegrations();
  const terminal = options.terminal ?? config.companionTerminal ?? 'auto';
  const active = terminal === 'auto' ? detected.terminal : terminal;
  const width = options.width ?? config.companionWidth ?? 60;
  const requested = options.agents === undefined ? config.companionAgents ?? null : options.agents;
  const selected = remove ? [] : requested ?? detected.agents;
  if (!remove && (!terminals.includes(terminal) || !Array.isArray(selected) || selected.some(a => !agents.includes(a)))) {
    throw Error('Choose a supported terminal and agents (codex, claude, none or auto).');
  }
  if (!remove && (!Number.isInteger(width) || width < 20 || width > 80)) throw Error('Width must be an integer from 20 to 80.');
  const shortcut = options.shortcut === undefined
    ? savedShortcut(active, config.companionShortcut, previous)
    : shortcutFor(active, options.shortcut);
  const useShortcut = !remove && active !== 'manual';
  const wanted = new Set([...(useShortcut ? [active] : []), ...selected]);
  const names = new Set([...previous.map(m => m.name), ...wanted]);
  const lines = [];
  if (remove) lines.push('Remove Komado shortcuts and alert hooks. Keep reading data.');
  else {
    lines.push(useShortcut
      ? active + '  ' + shortcut + ' opens Komado on the right at ' + width + '%'
      : 'Manual split. Open a second pane and run komado companion.');
    if (selected.length) {
      lines.push(
        'Watch all local sessions for ' + [...new Set(selected)].join(', ') + ' while Companion is open.',
        'Hooks keep event type, time, agent and a hashed session ID locally.',
        'No prompt, response or transcript is saved by Komado. Reply in your agent pane.',
      );
    } else lines.push('No agent hooks.');
  }
  let blocked = false;
  const managed = [];
  const changes = [];
  const seen = new Set([paths.configFile]);
  for (const name of names) {
    const old = previous.find(m => m.name === name);
    const entry = wanted.has(name) ? integrationEntry(name, { width, shortcut }) : null;
    let file;
    try {
      file = configPath(name);
      if (seen.has(file)) throw Error('Overlapping settings paths.');
      seen.add(file);
      if (old && old.file !== file) throw Error('Old settings are at ' + old.file + '. Remove them from the original environment first.');
      const before = read(file);
      if (name === 'windows-terminal' && before === null && entry) {
        throw Error('Open Windows Terminal first or set KOMADO_WT_SETTINGS to settings.json.');
      }
      const created = new Set(old?.created);
      const newFile = before === null || old?.newFile === true;
      let after = !entry && before === null ? null : editIntegration(name, before || '', old?.entry, entry, created);
      // Delete a Komado-created file only if it still exactly matches the
      // generated file. Even an added comment belongs to the user.
      if (!entry && newFile && before !== null && before === editIntegration(name, '', null, old.entry, new Set())) {
        after = null;
      }
      if (entry) managed.push({ name, file, entry, newFile, created: [...created] });
      if (before !== after) requireWritable({ file, before });
      const action = before === after ? 'Unchanged' : after === null ? 'Remove generated file'
        : !entry ? 'Remove Komado entries' : before === null ? 'Create' : 'Update';
      lines.push(action + '  ' + file);
      if (before === after) continue;
      changes.push({ file, before, after });
      if (entry?.hooks) {
        lines.push('  ' + Object.keys(entry.hooks).join(', '), '  ' + entry.hooks.Stop[0].hooks[0].command);
      } else if (entry) lines.push(...(entry.actions?.[0].command.commandline ?? entry).split('\n'));
    } catch (err) {
      blocked = true;
      lines.push('Skipped ' + (file || name) + '. ' + err.message);
      if (entry) {
        const snippet = typeof entry === 'string' ? entry : JSON.stringify(entry, null, 2);
        lines.push('Manual snippet for ' + name + ' (merge with existing settings)', ...snippet.split('\n'));
      }
    }
  }
  const prefs = remove ? { companionManaged: [] } : {
    companionWidth: width, companionShortcut: shortcut, companionTerminal: terminal,
    companionAgents: requested, companionManaged: managed,
  };
  if (remove && previous.some(record => agents.includes(record.name))) {
    prefs.companionEventsSince = null;
  } else if (!remove && config.companionEventsSince === null) {
    prefs.companionEventsSince = eventStamp();
  }
  const patch = (remove && !previous.length) || Object.keys(prefs).every(k => equal(config[k], prefs[k])) ? null : prefs;
  // Setup can precede the first interactive launch.
  if (patch && settings.before === null) patch.guideSeen = false;
  if (patch) {
    try {
      requireWritable(settings);
      lines.push('Save preferences  ' + settings.file);
    } catch (err) {
      blocked = true;
      lines.push(err.message);
    }
  }
  const changed = Boolean(changes.length || patch);
  if (blocked) lines.push('No changes applied. Resolve conflicts or use manual setup.');
  else if (changed) lines.push('Existing files get dated .before- backups.');
  else lines.push(remove ? 'Nothing to remove.' : 'Already configured.');
  const hints = [];
  if (selected.length) hints.push('Start or resume the agent and review hooks in /hooks.');
  const previousKey = retiredTmuxKey(previous.find(m => m.name === 'tmux')?.entry,
    managed.find(m => m.name === 'tmux')?.entry);
  if (!blocked && previousKey) {
    hints.push('Reloading tmux keeps old keys. If the old key still launches Komado, run ' + previousKey + ' in that server.');
  }
  if (active === 'tmux' && !remove) hints.push('Reload the tmux config or start a new server.');
  if (active === 'kitty' && !remove) hints.push('Reload kitty 0.36+ with the splits layout enabled.');
  lines.push(...hints);
  return {
    lines: lines.map(sanitizeTerminalText), blocked, changed,
    apply() {
      if (blocked) throw Error('Resolve the setup conflicts first.');
      commit(changes, settings, patch);
      return [remove ? 'Komado integrations removed.' : 'Companion configured.', ...hints].join(' ');
    },
  };
}

export function setupPreview(options = {}) { return preview(options, false); }
export function removalPreview() { return preview({}, true); }

function integrationProblem(record, config) {
  try {
    const file = configPath(record.name);
    if (file !== record.file) return 'settings location differs in this environment';
    const text = read(file);
    if (text === null) return 'settings file missing';
    const issue = checkManagedEntry(record.name, text, record.entry);
    if (issue) return issue;
    const local = integrationEntry(record.name, {
      width: config.companionWidth,
      shortcut: savedShortcut(record.name, config.companionShortcut, config.companionManaged),
    });
    return equal(record.entry, local) ? null : 'saved command differs from this installation';
  } catch { return 'cannot verify settings file'; }
}

// Inspect the files on disk, not a staged edit or a hypothetical setup.
// Don't run agent commands or print command lines, paths or session data.
export function companionDiagnostics() {
  const found = detectIntegrations();
  const lines = [
    'Companion checks (read-only)',
    'Detected terminal   ' + found.terminal,
    hasRecentMonitor() ? 'Recent Companion listener detected' : 'No recent Companion listener detected',
  ];
  const names = { codex: 'Codex', claude: 'Claude Code' };
  for (const agent of agents) {
    lines.push(names[agent] + ' CLI   ' + (found.agents.includes(agent) ? 'on PATH' : 'missing from this PATH'));
  }
  let failed = false;
  try {
    const saved = JSON.parse(read(paths.configFile) ?? '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw Error();
    const config = { ...DEFAULT_CONFIG, ...saved };
    const records = managedRecords(config);
    for (const record of records) {
      const agent = agents.includes(record.name);
      const label = agent ? names[record.name] + ' hooks' : record.name + ' shortcut';
      const issue = integrationProblem(record, config);
      if (issue || (agent && !found.agents.includes(record.name))) failed = true;
      lines.push(label + '   ' + (issue || 'file and entries verified'));
    }
    if (!records.some(r => terminals.includes(r.name))) lines.push('No managed shortcut. Use a manual split.');
    for (const name of agents) {
      if (!records.some(r => r.name === name)) lines.push(names[name] + ' hooks   not configured by Komado');
    }
    if (failed) lines.push('Check PATH and review setup with komado companion setup --dry-run.');
    else if (!records.length) lines.push('Connect agents with komado companion setup.');
  } catch {
    failed = true;
    lines.push('Cannot read the Komado setup record. Check config.json.');
  }
  lines.push('Agent sessions and hook trust are unknown. Check /hooks in each agent.',
    'To test delivery, run komado companion and finish a turn in the agent.');
  return { lines, failed };
}

export async function runSetupCommand([command, ...args]) {
  if (!['setup', 'doctor', 'remove'].includes(command)) throw Error('Usage: komado companion setup|doctor|remove');
  const { values } = parseArgs({
    args, options: {
      terminal: { type: 'string' }, width: { type: 'string' }, shortcut: { type: 'string' },
      agents: { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('komado companion setup|doctor|remove [--dry-run] [--yes]\n' +
      '  --terminal ' + terminals.join('|') + '   --agents auto|codex,claude|none\n' +
      '  --width 20-80   --shortcut ctrl+alt+k (tmux defaults to prefix+K)');
    return;
  }
  if (command === 'remove' && ['terminal', 'width', 'shortcut', 'agents'].some(k => values[k] !== undefined)) {
    throw Error('Remove clears all managed integrations. To change a selection, use setup instead.');
  }
  if (command === 'doctor') {
    const report = companionDiagnostics();
    console.log(report.lines.join('\n'));
    if (report.failed) process.exitCode = 1;
    return;
  }
  const plan = command === 'remove' ? removalPreview() : setupPreview({
    terminal: values.terminal,
    width: values.width === undefined ? undefined : Number(values.width),
    shortcut: values.shortcut,
    agents: values.agents === 'auto' ? null : values.agents === 'none' ? [] : values.agents?.split(','),
  });
  console.log(plan.lines.join('\n'));
  if (plan.blocked) { process.exitCode = 1; return; }
  if (values['dry-run'] || !plan.changed) return;
  if (!values.yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Review the preview and run with --yes to apply.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question('Apply these changes? [y/N] ');
      if (!/^(y|yes)$/i.test(answer.trim())) return;
    } finally { rl.close(); }
  }
  console.log(plan.apply());
}
