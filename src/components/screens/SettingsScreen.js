import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from '../TextInput.js';
import { useUI, useCompanionStatus } from '../../ui-context.js';
import { getConfig, refreshConfig, setConfig } from '../../state/store.js';
import { libraryIssue, scan } from '../../sources/local/index.js';
import { isLoggedIn, logout } from '../../sources/mangadex/auth.js';
import { pickInlineBackend, RENDERER_CYCLE } from '../../render/detect.js';
import { Options } from '../Options.js';
import { Header, KeyHints, ResizeHint } from '../ui.js';
import { sanitizeTerminalText } from '../../lib/text.js';
import { actionFor, inkKey, keyLabel } from '../../lib/shortcuts.js';
import { getInkViewport, isInkViewportUsable } from '../../lib/layout.js';
import { performUninstall, uninstallTargets, displayPath, formatUninstallSummary } from '../../uninstall.js';
import { pageCacheStats, sweepPageCache, clearPageCache } from '../../state/pageCache.js';
import { hasIntegrations, removalPreview } from '../../companion/setup.js';
import { terminals, savedShortcut } from '../../companion/integrations.js';
import { testNotification } from '../../companion/monitor.js';
import { CompanionScreen } from './CompanionScreen.js';

const RATING_PRESETS = [
  ['safe'],
  ['safe', 'suggestive'],
  ['safe', 'suggestive', 'erotica'],
  ['safe', 'suggestive', 'erotica', 'pornographic'],
];
const cycle = (list, current) => list[(list.indexOf(current) + 1) % list.length];
const PAGE_CACHE_SIZES = [0, 256, 512, 1024, 2048];
const formatMB = bytes => `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;

function savedLaunchKey(cfg) {
  const records = Array.isArray(cfg.companionManaged) ? cfg.companionManaged : [];
  const terminal = records.find(entry => terminals.includes(entry?.name))?.name;
  return terminal && savedShortcut(terminal, cfg.companionShortcut, records);
}

export function SettingsScreen({ params = {} }) {
  if (params.section === 'companion') return <CompanionScreen editLaunch={params.editLaunch} />;
  return <SettingsMenu section={params.section || 'main'} />;
}

function SettingsMenu({ section }) {
  const ui = useUI();
  const { setTyping } = ui;
  const viewport = getInkViewport(ui.dimensions);
  const usable = isInkViewportUsable(viewport);
  const [saved, setCfg] = useState(getConfig);
  // App subscribes to updates from the monitor. Keep only the folder list
  // pinned to its original snapshot so a reorder cannot change a delete target.
  const cfg = ui.config ?? saved;
  const companion = Boolean(ui.monitor);
  const { status, snapshot, hint } = useCompanionStatus();
  const [libraryIssues, setLibraryIssues] = useState([]);
  const [editing, setEditing] = useState(null);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const [highlighted, setHighlighted] = useState('');
  const [cacheBytes, setCacheBytes] = useState(null);
  const usageRequest = useRef(null);
  const [, refresh] = useState(0);
  const loggedIn = isLoggedIn();
  const cells = pickInlineBackend(cfg, ui.caps) === 'chafa-symbols' ? 'Chafa' : 'Half-block';
  const reader = ui.pixelFormat === 'sixel' ? 'Sixel' : ui.pixelFormat === 'kitty' ? 'Kitty' : cells;
  const titles = {
    main: `Settings / ${companion ? 'Companion' : 'Standalone'}${ui.version ? '  v' + ui.version : ''}`,
    reading: 'Reading / ' + reader, notifications: companion ? 'Notifications / ' + status : 'For Companion sessions',
    library: 'Library', storage: 'Storage / MangaDex', mangadex: 'MangaDex', advanced: 'Advanced',
  };
  const cacheUsage = cacheBytes === null ? 'checking…' : cacheBytes < 0 ? 'unavailable'
    : cacheBytes > 0 && cacheBytes < 0.05 * 1024 * 1024 ? '<0.1 MB used' : formatMB(cacheBytes) + ' used';
  const cacheSize = cfg.pageCacheMB > 0 ? cfg.pageCacheMB + ' MB' : 'off';

  // A second reader can update settings while this window is browsing.
  // Take a fresh snapshot on entry, without reordering an active menu.
  useLayoutEffect(() => {
    const latest = refreshConfig();
    setCfg(latest);
    if (section === 'library') setLibraryIssues(latest.localLibraryPaths.map(libraryIssue));
  }, [section]);

  useLayoutEffect(() => {
    setTyping(!!editing);
    return () => setTyping(false);
  }, [editing, setTyping]);

  const measureCache = async () => {
    const request = pageCacheStats().catch(() => null);
    usageRequest.current = request;
    const stats = await request;
    if (request !== usageRequest.current) return;
    setCacheBytes(stats?.bytes ?? -1);
    return stats;
  };
  useEffect(() => {
    if (section !== 'storage') return;
    measureCache();
    return () => { usageRequest.current = null; };
  }, [section]);

  const save = patch => setCfg(setConfig(patch));
  const recheckPath = folder => {
    const latest = refreshConfig();
    setCfg(latest);
    const checks = latest.localLibraryPaths.map(libraryIssue);
    setLibraryIssues(checks);
    const index = latest.localLibraryPaths.indexOf(folder);
    setNotice(index < 0 ? 'Folder already removed in another window.'
      : checks[index]?.message || 'Folder accessible. Reopen Local library to refresh.');
  };
  const savePath = (folder, added = false) => {
    let alreadyRemoved = false;
    const latest = setConfig(({ localLibraryPaths: folders }) => {
      if (added) return { localLibraryPaths: [...folders, folder] };
      const index = folders.indexOf(folder);
      if (index < 0) { alreadyRemoved = true; return null; }
      return { localLibraryPaths: folders.filter((_, i) => i !== index) };
    });
    if (alreadyRemoved) return recheckPath(folder);
    setCfg(latest);
    // Removable drives and network shares may be offline at setup time.
    // Probe them only after releasing the settings lock.
    const issues = latest.localLibraryPaths.map(libraryIssue);
    setLibraryIssues(issues);
    setNotice(added ? issues.at(-1)?.message || 'Folder saved.' : '');
    scan();
  };
  const edit = (field, initial = '') => { setDraft(initial); setEditing(field); };
  const open = section => ui.navigate('settings', { section });
  const toggle = (id, label, detail) => ({
    id, label, value: cfg[id] ? 'on' : 'off', detail, run: () => save({ [id]: !cfg[id] }),
  });
  const page = (id, label, value, detail) => ({ id, label, value, detail, run: () => open(id) });
  const uninstall = {
    id: 'uninstall', label: 'Uninstall komado…', danger: true,
    detail: 'Delete the shell install, integrations and all reading data.',
    run: () => edit('uninstall'),
  };
  const clear = {
    id: 'clearPageCache', label: 'Clear page cache', value: cacheUsage,
    detail: 'Delete downloaded pages. Your reading progress stays saved.',
    run: async () => {
      // A failed clear can still have removed some pages. Never infer the
      // remaining usage from success/failure or a stale scan on menu entry.
      try { clearPageCache(); }
      catch (err) { measureCache(); throw err; }
      const stats = await measureCache();
      if (stats === null) setNotice('Could not verify the page cache. Check folder permissions.');
      else if (stats) setNotice(stats.files ? 'Pages remain. Retry clearing the cache.' : 'Page cache cleared.');
    },
  };
  const shortcuts = {
    id: 'shortcuts', label: 'Keyboard shortcuts', value: Object.keys(cfg.shortcuts).length ? 'custom' : 'defaults',
    detail: 'Change reader and menu keys or restore the defaults.',
    run: () => ui.navigate('shortcuts'),
  };
  const guide = { id: 'guide', label: 'How to use Komado', value: 'guide', detail: 'Learn browsing, reading and split controls.', run: () => ui.openPanel('guide') };
  const launchKey = savedLaunchKey(cfg);
  const setup = page('companion', 'Companion setup', launchKey || (cfg.companionTerminal === 'manual' ? 'manual' : 'configure'),
    launchKey ? `New splits start at ${cfg.companionWidth}%. Review shortcut and hooks.` : 'Set up a separate pane with agent alerts.');
  const channels = !cfg.notifyInput && !cfg.notifyDone ? (cfg.agentBadge ? 'working only' : 'alerts off')
    : cfg.agentBadge ? (cfg.desktopNotifications ? 'badge+desktop' : 'badge')
    : cfg.desktopNotifications ? 'desktop' : 'list only';
  const alerts = page('notifications', companion ? 'Notifications' : 'Companion alerts',
    companion && hint ? status : channels,
    companion ? hint || 'Choose agent events, badge and desktop alerts.' : 'Preferences for Companion. This window has no listener.');
  const mouseOff = process.env.KOMADO_NO_MOUSE === '1';
  const mouse = [
    toggle('clickToAdvance', 'Click to advance', mouseOff ? 'Overridden here by KOMADO_NO_MOUSE=1.' : 'Click the page to advance, even mid-scroll.'),
    toggle('wheelScroll', 'Mouse wheel scrolling', mouseOff ? 'Overridden here by KOMADO_NO_MOUSE=1.' : 'Pan tall pages using your mouse wheel.'),
  ];
  const smoothOff = process.env.KOMADO_NO_SMOOTH === '1';
  const smooth = toggle('smoothScroll', 'Smooth scrolling', smoothOff
    ? 'Overridden here by KOMADO_NO_SMOOTH=1.' : 'Smooth panning in Sixel width mode only.');
  const canChooseRenderer = !ui.pixelFormat && ui.caps?.chafa;
  const chafa = ui.caps?.chafa ? 'Chafa ' + (ui.caps.chafaVersion || 'available') : 'Chafa unavailable';
  const renderer = {
    id: 'renderer', label: 'Cell renderer', value: cfg.renderer,
    detail: ui.pixelFormat ? `Fallback for non-pixel terminals. ${chafa}.` : `Using ${cells}. ${chafa}.`,
    run: () => save({ renderer: cycle(RENDERER_CYCLE, cfg.renderer) }),
  };
  const canSmooth = ui.pixelFormat === 'sixel' && !smoothOff;
  const preset = RATING_PRESETS.find(p => p.join() === cfg.contentRating.join());
  const folders = cfg.localLibraryPaths.length;
  const menus = {
    main: [
      page('reading', 'Reading', reader + (cfg.defaultFit ? ' · page' : ' · width'),
        mouseOff ? 'Mouse disabled by KOMADO_NO_MOUSE=1.' : 'Page fit and controls for this terminal.'),
      ...(companion ? [alerts, setup] : []),
      page('library', 'Library', folders + (folders === 1 ? ' folder' : ' folders'), 'Add, recheck or remove local manga folders.'),
      page('mangadex', 'MangaDex', cfg.language + (loggedIn ? ' · signed in' : ' · guest'), 'Account, language, content filters and data saver.'),
      page('storage', 'Storage', cacheSize, 'MangaDex page cache limit, usage and cleanup.'),
      shortcuts,
      ...(!companion ? [setup] : []),
      guide,
      page('advanced', 'Advanced', 'other defaults', companion
        ? 'Other reader defaults and uninstall options.' : 'Other readers, Companion alerts and uninstall.'),
    ],
    reading: [
      ...(mouseOff ? [] : mouse),
      { id: 'defaultFit', label: 'Default page fit', value: cfg.defaultFit ? 'whole page' : 'width',
        detail: 'Starting fit when you open the reader.', run: () => save({ defaultFit: !cfg.defaultFit }) },
      ...(canSmooth ? [smooth] : []),
      ...(canChooseRenderer ? [renderer] : []),
      shortcuts,
    ],
    notifications: [
      ...(companion ? [{ id: 'alerts', label: 'Agent alerts', value: hint ? status : (snapshot?.alerts?.length ?? 0) + ' pending',
        detail: hint || snapshot?.badge || 'Open the alert list. Closing it acknowledges alerts.',
        run: () => ui.openPanel('alerts') }] : []),
      toggle('agentBadge', 'Reader badge', 'Show the priority session on Home and in the reader.'),
      toggle('desktopNotifications', 'Desktop notifications', 'Off keeps in-app alerts. Requires Companion.'),
      toggle('notifyInput', 'Input and approvals', 'Show requests in the list and any enabled channels.'),
      toggle('notifyDone', 'Turn finished', 'Show finished turns in the list and enabled channels.'),
      { id: 'test', label: 'Send test notification', detail: 'Send one sample to this desktop, even if alerts are off.',
        run: async () => { setNotice('Sending…'); setNotice(await testNotification()); } },
      setup,
    ],
    library: [
      { id: 'addPath', label: 'Add library path…', detail: 'Enter a folder containing manga folders or CBZ, CBR or ZIP files.', run: () => edit('addPath') },
      ...saved.localLibraryPaths.map((folder, i) => {
        const issue = libraryIssues[i];
        return {
          id: 'path:' + i, label: folder, danger: !!issue,
          value: (issue ? issue.label + '   ' + keyLabel('select', cfg) + ' recheck   ' : '')
            + keyLabel('removePath', cfg) + ' remove',
          detail: 'Removing this path never deletes the files.',
          run: () => recheckPath(folder),
        };
      }),
    ],
    mangadex: [
      { id: 'account', label: loggedIn ? 'Log out of MangaDex' : 'Log in to MangaDex…',
        detail: loggedIn ? 'Sign out locally. Keep your reading history.' : 'Optional. Unlock follows and chapter sync.',
        run: () => { if (!loggedIn) return ui.navigate('login'); logout(); refresh(n => n + 1); } },
      ...(loggedIn ? [toggle('syncProgress', 'Sync reading progress', 'Send chapter completion to MangaDex.')] : []),
      { id: 'language', label: 'Language', value: cfg.language, detail: 'Chapter translation language.', run: () => edit('language', cfg.language) },
      toggle('dataSaver', 'Data saver', 'Download smaller page images when available.'),
      { id: 'rating', label: 'Content rating', value: preset ? ['safe only', '≤ suggestive', '≤ erotica', 'all ratings'][preset.length - 1] : 'custom',
        detail: 'Includes ' + (cfg.contentRating.join(', ') || 'default ratings'),
        run: () => save({ contentRating: cycle(RATING_PRESETS, preset) }) },
    ],
    storage: [
      { id: 'pageCache', label: 'Page cache limit', value: cacheSize,
        detail: 'Turning caching off keeps downloads until you clear them.',
        run: async () => {
          const limit = PAGE_CACHE_SIZES.find(s => s > cfg.pageCacheMB) ?? 0;
          save({ pageCacheMB: limit });
          if (limit) {
            await sweepPageCache();
            await measureCache();
          }
        } },
      clear,
    ],
    advanced: [
      // Preserve access to saved preferences for other terminals without
      // suggesting that they alter the active renderer or start a listener.
      ...(!canChooseRenderer ? [renderer] : []),
      ...(!canSmooth ? [smooth] : []),
      ...(mouseOff ? mouse : []),
      ...(!companion ? [alerts] : []),
      uninstall,
    ],
  };

  const fail = err => setNotice(err.code
    ? `Could not save settings (${err.code}). Check config.json and try again.`
    : sanitizeTerminalText(err.message || 'Could not save settings.'));
  const activate = async item => {
    setNotice('');
    try { await item.run?.(); } catch (err) { fail(err); }
  };

  const submit = () => {
    setNotice('');
    try {
      if (editing === 'uninstall' && draft.trim().toLowerCase() === 'uninstall') {
        removalPreview().apply();
        const results = performUninstall();
        process.once('exit', () => process.stdout.write(`\n${formatUninstallSummary(results)}\n`));
        ui.exit();
      } else if (editing === 'language') save({ language: draft.trim() || 'en' });
      else if (editing === 'addPath' && draft.trim()) savePath(draft.trim(), true);
    } catch (err) {
      fail(err);
      if (editing !== 'uninstall') return; // Keep the draft available for retry.
    }
    setEditing(null);
    setDraft('');
  };

  const cancelEdit = () => { setEditing(null); setDraft(''); setNotice(''); };
  useInput((input, key) => {
    if (ui.blocked) return;
    if (editing) {
      if (!usable && key.escape) cancelEdit();
      return;
    }
    if (!usable || !highlighted.startsWith('path:')) return;
    if (actionFor('settings', inkKey(input, key), cfg) === 'removePath') {
      // Another window can add, remove or reorder rows while this one is
      // open. Remove only the folder the user actually highlighted.
      const folder = saved.localLibraryPaths[Number(highlighted.slice(5))];
      try { savePath(folder); } catch (err) { fail(err); }
    }
  });

  const issue = highlighted.startsWith('path:')
    ? libraryIssues[Number(highlighted.slice(5))]
    : libraryIssues.findLast(Boolean);
  if (!editing) return <Options title={titles[section]} items={menus[section]} select={activate}
    note={notice || issue?.message}
    onHighlight={item => { if (highlighted !== item.id) { setHighlighted(item.id); setNotice(''); } }} />;
  if (!usable) return <ResizeHint />;
  const danger = editing === 'uninstall';
  const confirm = viewport.cols < 44 ? 'Erase all data? Type uninstall' : 'Erase all data? Type uninstall to confirm.';
  return (
    <Box flexDirection="column" width={viewport.cols}>
      {viewport.rows > 3 && <Header title={danger ? 'Uninstall komado' : titles[section]} compact />}
      {danger && viewport.rows >= 9 && (
        <Box flexDirection="column">
          <Text color="redBright" bold>This permanently deletes:</Text>
          {uninstallTargets().map(t => <Text key={t.path} wrap="truncate-end" color="red">
            {sanitizeTerminalText(displayPath(t.path) + '  ' + t.label)}
          </Text>)}
          {hasIntegrations() && <Text color="red" wrap="truncate-end">Removes managed shortcuts and hooks too.</Text>}
        </Box>
      )}
      {danger && viewport.rows >= 5 && viewport.rows < 9 && (
        <Text wrap="truncate-end" color="red">Deletes history and login.</Text>
      )}
      <Text wrap="truncate-end" color={danger ? 'redBright' : notice ? 'yellow' : 'cyanBright'}>
        {notice || (danger ? confirm : editing === 'language' ? 'Language code (en, fr, ja…)' : 'New library path (folder of manga / CBZ)')}
      </Text>
      <Box height={1} width={viewport.cols} flexDirection="column">
        <TextInput width={viewport.cols} value={draft} onChange={setDraft} onSubmit={submit} onEscape={cancelEdit} />
      </Box>
      <KeyHints compact hints={[['Enter', danger ? 'confirm' : 'save'], ['Esc', 'cancel']]} />
    </Box>
  );
}
