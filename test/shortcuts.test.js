import { describe, it, expect } from 'vitest';
import { bindings, actionFor, conflictFor, keyLabel, inkKey, rawKey, helpLines } from '../src/lib/shortcuts.js';

describe('configurable keys', () => {
  it('keeps aliases and distinct reader defaults, with no simultaneous collisions', () => {
    for (const b of bindings) expect(conflictFor(b.id, {})).toBe('');
    for (const [scope, key, expected] of [
      ['pixel', 'q', 'back'], ['cell', 'q', 'quit'], ['pixel', 'd', 'nextPage'],
      ['cell', 'l', 'nextPage'], ['cell', 'r', 'renderer'], ['search', 'r', 'retry'],
      ['manga', 'r', 'resume'], ['home', 'G', 'last'], ['home', 'g', 'first'],
      ['cell', 'n', 'nextChapter'], ['pixel', 'N', 'nextChapter'],
    ]) expect(actionFor(scope, key, {})).toBe(expected);
  });

  it('rejects conflicts across overlapping contexts, including secondary keys', () => {
    expect(conflictFor('up', { shortcuts: { up: ['G'] } })).toMatch(/Last item/);
    expect(conflictFor('help', { shortcuts: { help: ['l'] } })).toMatch(/Next page/);
    expect(conflictFor('down', { shortcuts: { down: ['b', 'b'] } })).toMatch(/different/);
    expect(conflictFor('retry', { shortcuts: { retry: ['f'] } })).toBe('');
    expect(conflictFor('fit', { shortcuts: { alerts: ['f'] } })).toMatch(/alerts/);
  });

  it('normalizes only supported keys, including application mode and named keys', () => {
    for (const [token, name] of [['\x1bOA', 'Up'], ['\x1b[A', 'Up'], ['\x1b[6~', 'PgDn'], ['\r', 'Enter'], [' ', 'Space']]) {
      expect(rawKey(token)).toBe(name);
    }
    expect(inkKey('j', { ctrl: true })).toBeNull();
    expect(inkKey('', { escape: true, meta: true })).toBe('Esc');
    expect(inkKey('paste', {})).toBeNull();
    expect(rawKey('\x1b[<0;40;1M')).toBeNull();
  });

  it('renders the mapped alias in help and shares overrides between readers', () => {
    const cfg = { shortcuts: { nextPage: ['x', 'X'] } };
    for (const scope of ['cell', 'pixel']) {
      expect(actionFor(scope, 'x', cfg)).toBe('nextPage');
      expect(actionFor(scope, 'Right', cfg)).toBeNull();
      expect(keyLabel('nextPage', cfg, scope)).toBe('x/X');
      expect(helpLines(scope, cfg).join('\n')).toMatch(/x\/X\s+Next page/);
    }
  });
});
