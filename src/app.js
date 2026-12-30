import { useState, useCallback, useSyncExternalStore } from 'react';
import { Box, useApp, useInput } from 'ink';
import { UIContext } from './ui-context.js';
import { useStdoutDimensions } from './hooks/useStdoutDimensions.js';
import { actionFor, inkKey } from './lib/shortcuts.js';
import { Guide } from './components/screens/Guide.js';
import { ShortcutsScreen } from './components/screens/ShortcutsScreen.js';
import { getConfig, setConfig, subscribeConfig, flushProgress } from './state/store.js';
import { getInkViewport } from './lib/layout.js';
import { HomeScreen } from './components/screens/HomeScreen.js';
import { SearchScreen } from './components/screens/SearchScreen.js';
import { MangaScreen } from './components/screens/MangaScreen.js';
import { ReaderScreen } from './components/screens/ReaderScreen.js';
import { SettingsScreen } from './components/screens/SettingsScreen.js';
import { ContinueScreen } from './components/screens/ContinueScreen.js';
import { LoginScreen } from './components/screens/LoginScreen.js';
import { LibraryScreen } from './components/screens/LibraryScreen.js';

const SCREENS = {
  home: HomeScreen,
  search: SearchScreen,
  manga: MangaScreen,
  reader: ReaderScreen,
  settings: SettingsScreen,
  shortcuts: ShortcutsScreen,
  continue: ContinueScreen,
  login: LoginScreen,
  library: LibraryScreen,
};

export function App({ version, caps = {}, onViewer, initialRoute = null, initialStack = null, firstRun = false, monitor = null }) {
  const { exit } = useApp();
  const dimensions = useStdoutDimensions();
  const config = useSyncExternalStore(subscribeConfig, getConfig);
  const [overlay, setOverlay] = useState(firstRun ? 'welcome' : null);
  const [openingReader, setOpeningReader] = useState(false);
  const closePanel = () => {
    if (overlay === 'welcome') {
      try { setConfig({ guideSeen: true }); } catch { /* read-only homes can still use the reader */ }
    }
    if (overlay === 'alerts') monitor?.acknowledge();
    setOverlay(null);
  };
  const viewport = getInkViewport(dimensions);
  const [stack, setStack] = useState(
    initialStack ?? (initialRoute ? [{ name: 'home', params: {} }, initialRoute] : [{ name: 'home', params: {} }]),
  );
  const [typing, setTyping] = useState(false);

  const navigate = useCallback((name, params = {}) => setStack((s) => [...s, { name, params }]), []);
  // Attach settled view state to this route only. Requests still abort on
  // unmount, and leaving the route drops its results rather than caching forever.
  const remember = useCallback(view => setStack(s => [
    ...s.slice(0, -1), { ...s.at(-1), view },
  ]), []);
  const goBack = useCallback(view => setStack(s => {
    if (s.length < 2) return s;
    const parent = s.slice(0, -1);
    if (view && parent.at(-1).name === 'manga') parent[parent.length - 1] = { ...parent.at(-1), view };
    return parent;
  }), []);
  const replace = useCallback((name, params = {}) => setStack((s) => [...s.slice(0, -1), { name, params }]), []);
  const quit = useCallback(() => {
    flushProgress();
    exit();
  }, [exit]);

  const current = stack[stack.length - 1];
  // Forms and the two readers each own their entire input stream.
  useInput((input, key) => {
    const action = actionFor(current.name, inkKey(input, key), config);
    if (action === 'quit') quit();
    else if (action === 'back') goBack();
    else if (!openingReader && (action === 'help' || action === 'alerts')) setOverlay(action);
  }, { isActive: !typing && !overlay && current.name !== 'reader' });
  const Screen = SCREENS[current.name] || HomeScreen;
  // Settings and the handoff must agree, including the probe, cache availability
  // and explicit escape hatch. The pixel viewer prefers kitty over sixel.
  const pixelFormat = onViewer && caps.chafa && !process.env.KOMADO_NO_PIXEL
    ? (caps.kitty ? 'kitty' : caps.sixel ? 'sixel' : null) : null;
  const openReader = useCallback(
    (payload) => {
      const parent = stack.at(-1);
      const returnStack = parent.name === 'manga' ? [
        ...stack.slice(0, -1),
        { ...parent, view: { chapterId: payload.chapters[payload.chapterIndex]?.id } },
      ] : stack;
      if (pixelFormat) onViewer(payload, returnStack);
      else setStack([...returnStack, { name: 'reader', params: payload }]);
    },
    [onViewer, pixelFormat, stack],
  );
  const ctx = {
    monitor, config, remember, view: current.view, setOpeningReader, blocked: !!overlay, openPanel: setOverlay, scope: current.name,
    navigate, goBack, replace, exit: quit, setTyping, dimensions, caps, pixelFormat, version, openReader,
  };

  // Remount on each push/pop so screens start with fresh state. The key includes
  // the depth so navigating back rebuilds the previous screen.
  return (
    <UIContext.Provider value={ctx}>
      <Box flexDirection="column" paddingX={viewport.paddingX}>
        <Box flexDirection="column" display={overlay ? 'none' : 'flex'}>
          <Screen key={`${stack.length}:${current.name}`} params={current.params} />
        </Box>
        {overlay && <Guide mode={overlay} scope={current.name} close={closePanel} />}
      </Box>
    </UIContext.Provider>
  );
}
