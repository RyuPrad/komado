import { createContext, useContext, useSyncExternalStore } from 'react';

// Shared app services handed to every screen: navigation stack control, the
// quit hook, terminal dimensions, and a `setTyping` flag screens raise while a
// text input is focused (so global keys like `q`/Esc don't fire mid-typing).
export const UIContext = createContext(null);

export function useUI() {
  const ctx = useContext(UIContext);
  if (!ctx) throw new Error('useUI must be used within <UIContext.Provider>');
  return ctx;
}

const noop = () => () => {};
const empty = () => null;

// An open mailbox doesn't prove that hooks were installed or approved.
// An absent agent list allows manual hooks, an empty one disables them.
export function useCompanionStatus() {
  const { monitor, config } = useUI();
  const snapshot = useSyncExternalStore(monitor?.subscribe ?? noop, monitor?.getSnapshot ?? empty);
  if (!monitor) return { status: 'standalone', hint: 'Run komado companion in a separate pane to see alerts here.' };
  if (snapshot?.unavailable) return { status: 'cache error', hint: 'Cannot listen. Check the cache folder and its permissions.' };
  if (config?.companionEventsSince === null || config?.companionAgents?.length === 0) {
    return { status: 'no agents', hint: 'Enable agent hooks in Settings > Companion setup.' };
  }
  return { status: 'listening', snapshot };
}
