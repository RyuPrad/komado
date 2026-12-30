import { tmuxForwardsSixel } from '../src/render/detect.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anchoredTop, pageRenderId, readerMouse, scrollAnchor } from '../src/lib/reader.js';

afterEach(() => vi.unstubAllEnvs());

it('keeps prefetched artwork through a change of server, but not a change of image', () => {
  const page = { cacheKey: 'mangadex/data/upload/page.png', url: 'https://first.invalid/' };
  const original = pageRenderId('ch', 0, page);
  expect(pageRenderId('ch', 0, { ...page, url: 'https://second.invalid/' })).toBe(original);
  expect(pageRenderId('ch', 0, { ...page, cacheKey: 'mangadex/data/new/page.png' })).not.toBe(original);
});

describe('reader mouse options', () => {
  const area = { left: 1, right: 80, top: 1, bottom: 23 };
  const click = (mouse) => {
    mouse.read('\x1b[<0;6;7M', area);
    return mouse.read('\x1b[<0;6;7m', area);
  };

  it('can enable clicks and the wheel independently', () => {
    vi.stubEnv('KOMADO_NO_MOUSE', '0');
    const wheel = readerMouse({ clickToAdvance: false });
    expect(wheel.start).toBe('\x1b[?1000h\x1b[?1006h');
    expect(wheel.stop).toBe('\x1b[?1006l\x1b[?1000l');
    expect(click(wheel)).toBeNull();
    expect(wheel.read('\x1b[<64;2;4M', area)).toBe('wheelUp');
    const clicks = readerMouse({ wheelScroll: false });
    expect(click(clicks)).toBe('nextPage');
    expect(clicks.read('\x1b[<65;2;4M', area)).toBeNull();
  });

  it('disables reporting entirely when both options are off or overridden', () => {
    for (const override of ['0', '1']) {
      vi.stubEnv('KOMADO_NO_MOUSE', override);
      const mouse = readerMouse(override === '1' ? {} : { wheelScroll: false, clickToAdvance: false });
      expect(mouse.start + mouse.stop).toBe('');
      expect(click(mouse)).toBeNull();
      expect(mouse.read('\x1b[<65;2;4M', area)).toBeNull();
    }
  });

  it('ignores non-left buttons and matched pairs spanning unavailable content', () => {
    vi.stubEnv('KOMADO_NO_MOUSE', '0');
    const mouse = readerMouse({});
    for (const code of [1, 2, 4, 8, 16, 32]) {
      expect(mouse.read(`\x1b[<${code};1;1M`, area)).toBeNull();
      expect(mouse.read(`\x1b[<${code};1;1m`, area)).toBeNull();
    }
    mouse.read('\x1b[<0;6;7M', null);
    expect(mouse.read('\x1b[<0;6;7m', area)).toBeNull();
    mouse.read('\x1b[<0;6;7M', area);
    expect(mouse.read('\x1b[<0;6;7m', null)).toBeNull();
    expect(mouse.read('\x1b[<0;6;7m', area)).toBeNull();
  });
});

describe('reader resize anchoring', () => {
  it('pins a bottom that was explicitly reached, leaving a fully visible page at the top', () => {
    const bottom = scrollAnchor(12, 32, 12);
    expect(anchoredTop(bottom, 16, 0)).toBe(0);
    expect(anchoredTop(bottom, 64, 44)).toBe(44);
    expect(anchoredTop(scrollAnchor(0, 12, 0), 64, 44)).toBe(0);
  });
});

it('checks the outer tmux client before trusting sixel, keeping the probe on older servers', () => {
  expect(tmuxForwardsSixel(() => '256,RGB,clipboard\n')).toBe(false);
  expect(tmuxForwardsSixel(() => 'RGB,sixel,focus\n')).toBe(true);
  expect(tmuxForwardsSixel(() => '')).toBe(true);
  expect(tmuxForwardsSixel(() => { throw Error('No attached client'); })).toBe(true);
});
