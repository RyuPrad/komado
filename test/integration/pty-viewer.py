#!/usr/bin/env python3
"""End-to-end smoke test for the Ink -> sixel handoff and both reader input paths.

Run after `npm run build` on Linux with chafa installed.  The test owns a
throwaway KOMADO_HOME and local manga library; it never reads or writes the
developer's real komado state.
"""

import binascii
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import time
import termios
import zlib


ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "dist" / "cli.js"


def png_chunk(kind, data):
    payload = kind + data
    return struct.pack(">I", len(data)) + payload + struct.pack(">I", binascii.crc32(payload) & 0xFFFFFFFF)


def write_test_png(target, width=48, height=180):
    # A tall, deterministic RGB page exercises full-width scaling and produces
    # more than a status-only frame without depending on Pillow/ImageMagick.
    scanlines = bytearray()
    for y in range(height):
        scanlines.append(0)  # PNG filter: none
        for x in range(width):
            shade = (x * 5 + y * 2) % 256
            scanlines.extend((shade, (shade + y) % 256, 255 - shade))
    data = (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + png_chunk(b"IDAT", zlib.compress(bytes(scanlines), 9))
        + png_chunk(b"IEND", b"")
    )
    target.write_bytes(data)


def attach_terminal():
    # Give chafa the same controlling TTY it would have in a real split.
    # This catches unwanted capability probes from background encoders.
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


class PtyApp:
    def __init__(self, env):
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
        self.master = master
        self.output = bytearray()
        self.proc = subprocess.Popen(
            ["node", str(CLI)],
            cwd=ROOT,
            env=env,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            preexec_fn=attach_terminal,
            close_fds=True,
        )
        os.close(slave)

    def read_once(self, timeout=0.1):
        ready, _, _ = select.select([self.master], [], [], timeout)
        if not ready:
            return
        try:
            chunk = os.read(self.master, 65536)
        except OSError:
            return
        self.output.extend(chunk)

    def wait_for(self, needle, timeout=12, start=0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.output.find(needle, start) >= 0:
                return
            if self.proc.poll() is not None:
                self.read_once(0)
                break
            self.read_once()
        tail = bytes(self.output[-2000:])
        raise AssertionError(f"timed out waiting for {needle!r}; exit={self.proc.poll()}; tail={tail!r}")

    def key(self, data, settle=0.2):
        os.write(self.master, data)
        time.sleep(settle)  # Ink consumes one key per data chunk.

    def close(self):
        if self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
                self.proc.wait(timeout=3)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        os.close(self.master)


def open_chapter(app):
    app.wait_for(b"Local library")
    app.key(b"j")
    app.key(b"j")
    app.key(b"\r")
    app.wait_for(b"PTY Smoke Manga")
    app.key(b"\r")
    app.wait_for(b"Chapter 1")
    app.key(b"\r")
    app.wait_for(b"\x1b[?1002h\x1b[?1006h", timeout=20)


def click_page(app):
    mark = len(app.output)
    app.key(b"\x1b[<0;40;", settle=0.02)
    app.key(b"12M\x1b[<0;40;12m")
    app.wait_for(b"2/2", timeout=20, start=mark)


def main():
    if not CLI.is_file():
        raise SystemExit("dist/cli.js is missing; run `npm run build` first")
    if shutil.which("chafa") is None:
        raise SystemExit("chafa is required for the pixel-viewer PTY smoke test")

    with tempfile.TemporaryDirectory(prefix="komado-pty-") as scratch:
        scratch = Path(scratch)
        home = scratch / "home"
        chapter = scratch / "library" / "PTY Smoke Manga" / "Chapter 1"
        chapter.mkdir(parents=True)
        home.mkdir()
        write_test_png(chapter / "page-001.png")
        write_test_png(chapter / "page-002.png", width=50)
        (home / "config.json").write_text(
            json.dumps({"localLibraryPaths": [str(scratch / "library")], "renderer": "halfblock"}),
            encoding="utf8",
        )

        env = os.environ.copy()
        env.update({
            # This child is an interactive terminal; Ink otherwise suppresses
            # live frames when it inherits the CI runner's environment flag.
            "CI": "false",
            "KOMADO_HOME": str(home),
            "KOMADO_FORCE_PIXEL": "1",
            "KOMADO_NO_MOUSE": "0",
            "KOMADO_NO_SMOOTH": "1",
            "KOMADO_SCROLL_DELTA": "0",
            "TERM": "xterm-256color",
        })
        # The host shell must not accidentally enable xterm-only strip scrolling.
        env.pop("XTERM_VERSION", None)
        env.pop("KOMADO_NO_PIXEL", None)

        app = PtyApp(env)
        try:
            open_chapter(app)

            # A DCS introducer proves that the raw viewer emitted a sixel frame.
            app.wait_for(b"\x1bP", timeout=20)
            # Mouse input can be enabled before the initial draw. Verify
            # that the synchronized frame containing this image finished.
            app.wait_for(b"\x1b[?2026l", timeout=20, start=app.output.find(b"\x1bP"))
            time.sleep(0.5)
            if app.proc.poll() is not None:
                raise AssertionError("the process exited immediately after the first pixel frame")
            click_page(app)

            if b"\x1b[16t" in app.output:
                raise AssertionError("captured page encoder queried the live terminal")

            # Raw mode consumes SIGINT, so Ctrl+C must be handled as a viewer key
            # and return to the Ink manga screen without killing the process.
            mark = len(app.output)
            app.key(b"\x03", settle=0.35)
            app.wait_for(b"\x1b[?1006l\x1b[?1002l", start=mark)
            app.wait_for(b"Chapters", start=mark)
            if app.proc.poll() is not None:
                raise AssertionError("Ctrl+C killed the app instead of closing the raw viewer")

            # A missing chapter can fail before Ink's deferred raw-mode
            # cleanup. Even this first error must take single-key input.
            moved = scratch / "offline"
            chapter.rename(moved)
            try:
                mark = len(app.output)
                app.key(b"\r")
                app.wait_for(b"Error:", start=mark)
                app.wait_for(b"\x1b[?1002h\x1b[?1006h", start=mark)
                if termios.tcgetattr(app.master)[3] & (termios.ICANON | termios.ECHO):
                    raise AssertionError("initial reader error left the terminal in cooked mode")
                mark = len(app.output)
                app.key(b"\x1b")
                app.wait_for(b"Chapters", start=mark)
            finally:
                moved.rename(chapter)

            app.key(b"q")
            try:
                code = app.proc.wait(timeout=8)
            except subprocess.TimeoutExpired as err:
                raise AssertionError("application did not exit after q") from err
            if code != 0:
                raise AssertionError(f"application exited with status {code}")
        finally:
            app.close()

        # Ink uses a readable stream and processes key chunks differently.
        # Verify fragmented reports against an actual TTY on that path too.
        app = PtyApp({**env, "KOMADO_NO_PIXEL": "1"})
        try:
            open_chapter(app)
            app.wait_for("▀".encode())
            click_page(app)
            app.wait_for("▀".encode(), start=app.output.rfind(b"2/2"))
            mark = len(app.output)
            app.key(b"\x1b")
            app.wait_for(b"\x1b[?1006l\x1b[?1002l", start=mark)
            app.wait_for(b"Chapters", start=mark)
            app.key(b"q")
            if app.proc.wait(timeout=8) != 0:
                raise AssertionError("cell reader app did not exit cleanly")
        finally:
            app.close()

    print("PTY pixel and cell reader smoke tests passed")


if __name__ == "__main__":
    main()
