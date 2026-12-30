import { useUI, useCompanionStatus } from '../../ui-context.js';
import { Options } from '../Options.js';
import { keyLabel } from '../../lib/shortcuts.js';
import { getAllProgress, getHistoryProblem } from '../../state/store.js';
import { isLoggedIn } from '../../sources/mangadex/auth.js';

export function HomeScreen() {
  const ui = useUI();
  const { snapshot, status } = useCompanionStatus();
  const hasProgress = getAllProgress().length > 0;

  const items = [
    { id: 'search', label: 'Search MangaDex', hint: 'online catalog' },
    { id: 'browse', label: 'Popular on MangaDex', hint: 'most followed' },
    ...(isLoggedIn() ? [{ id: 'library', label: 'My Library (MangaDex)', hint: 'your follows' }] : []),
    { id: 'local', label: 'Local library', hint: 'your CBZ / folders' },
    ...(hasProgress ? [{ id: 'continue', label: 'Continue reading', hint: 'resume' }] : []),
    { id: 'settings', label: 'Settings', hint: ui.monitor ? 'reading & alerts' : 'reading & library' },
    { id: 'guide', label: 'How to use Komado', hint: keyLabel('help', ui.config) + ' for help' },
    ...(ui.monitor ? [{ id: 'alerts', label: 'Agent alerts', hint: snapshot?.badge || status }] : []),
    { id: 'quit', label: 'Quit', hint: '' },
  ];

  const onSelect = (item) => {
    switch (item.id) {
      case 'search': return ui.navigate('search', { sourceId: 'mangadex', mode: 'search' });
      case 'browse': return ui.navigate('search', { sourceId: 'mangadex', mode: 'browse' });
      case 'library': return ui.navigate('library', { sourceId: 'mangadex' });
      case 'local': return ui.navigate('search', { sourceId: 'local', mode: 'browse' });
      case 'continue': return ui.navigate('continue');
      case 'settings': return ui.navigate('settings');
      case 'guide': return ui.openPanel('guide');
      case 'alerts': return ui.openPanel('alerts');
      case 'quit': return ui.exit();
      default: return undefined;
    }
  };

  return (
    <Options title={ui.monitor ? 'komado   /   Companion' : 'komado'}
      subtitle="Read online with MangaDex or open your own files."
      note={getHistoryProblem()} items={items} select={onSelect}
      hints={[['@move', 'move'], ['@select', 'select'], ['@help', 'help'], ['@quit', 'quit']]} />
  );
}
