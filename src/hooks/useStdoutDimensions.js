import { useState, useLayoutEffect } from 'react';
import { useStdout } from 'ink';

const read = stdout => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 });

// Terminal size + live updates on resize. The reader recomputes its viewport
// and re-renders the page at the new width from this.
export function useStdoutDimensions() {
  const { stdout, write } = useStdout();
  const [size, setSize] = useState(() => read(stdout));

  useLayoutEffect(() => {
    let timer;
    const onResize = () => {
      setSize(read(stdout));
      if (!stdout.isTTY) return;
      // ConPTY can reflow a line into several rows before Ink erases it.
      // Ink 5 tracks logical line counts, so relative erases then drift down
      // the screen. After the burst, re-anchor via Ink's write API: it resets
      // that count and immediately replays even a byte-identical final frame.
      clearTimeout(timer);
      timer = setTimeout(() => {
        stdout.write('\x1b[?2026h');
        try { write('\x1b[2J\x1b[H'); }
        finally { stdout.write('\x1b[?2026l'); }
      }, 65);
    };
    stdout.on('resize', onResize);
    return () => {
      clearTimeout(timer); // never clear the raw viewer after Ink hands off
      stdout.off('resize', onResize);
    };
  }, [stdout, write]);

  return size;
}
