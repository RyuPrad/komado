#!/usr/bin/env python3
"""Exercise the built Companion CLI, both generated hooks and the real pixel reader.

Run after npm run build on Linux with chafa. No real agents, credentials, user
settings, external services, or desktop notifications are involved.
"""

import fcntl
import json
import os
from pathlib import Path
import pty
import runpy
import shlex
import shutil
import struct
import subprocess
import tempfile
import termios


viewer = runpy.run_path(str(Path(__file__).with_name("pty-viewer.py")))
CLI = viewer["CLI"]
FRAME_END = b"\x1b[?2026l"
SIXEL = b"\x1bP"


class Companion(viewer["PtyApp"]):
    def __init__(self, env):
        self.master, slave = pty.openpty()
        self.output = bytearray()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
            self.proc = subprocess.Popen(
                ["node", str(CLI), "companion"], env=env, cwd=env["HOME"],
                stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
            )
        finally:
            os.close(slave)

    def frame(self, mark, expected):
        self.wait_for(expected, start=mark)
        self.wait_for(FRAME_END, start=self.output.find(expected, mark))
        return bytes(self.output[mark:])


def run(env, argv, data=b""):
    result = subprocess.run(
        argv, env=env, cwd=env["HOME"], capture_output=True, input=data, timeout=10,
    )
    if result.returncode:
        raise AssertionError(f"command exited {result.returncode}: {result.stderr!r}")
    return result.stdout, result.stderr


def hook(env, provider, event, **fields):
    config = Path(env["HOME"]) / (".codex/hooks.json" if provider == "codex" else ".claude/settings.json")
    hooks = json.loads(config.read_text(encoding="utf8"))["hooks"]
    argv = shlex.split(hooks[event][0]["hooks"][0]["command"])
    assert Path(argv[0]).resolve() == Path(shutil.which("node")).resolve()
    assert argv[1:] == [str(CLI), "companion", "hook", provider]
    payload = json.dumps({
        "session_id": "private-fixture-session", "hook_event_name": event,
        "message": "private-fixture-message\x1b[2J", **fields,
    }).encode()
    # Neither CLI should ever receive model-visible output or an approval.
    assert run(env, argv, payload) == (b"", b"")


def exercise(env):
    app = Companion(env)
    try:
        viewer["open_chapter"](app)
        # Raw input is ready before a cold page loads. Wait for the page
        # chip and the end of that frame before testing badge-only updates.
        assert SIXEL in app.frame(0, b"1/2")

        for provider, event, expected in [
            ("codex", "UserPromptSubmit", b"working"),
            ("codex", "Stop", b"done"),
            ("claude", "PermissionRequest", b"approve?"),
        ]:
            mark = len(app.output)
            hook(env, provider, event)
            update = app.frame(mark, expected)
            assert b"\x1b[24;1H" in update and b"1/2" in update
            assert SIXEL not in update and b"\x1b[2J" not in update, "badge repainted the image"

        mark = len(app.output)
        app.key(b"i")
        alerts = app.frame(mark, b"Agent alerts")
        assert b"Codex #" in alerts and b"Claude #" in alerts
        assert b"done" in alerts and b"approve?" in alerts
        mark = len(app.output)
        app.key(b"\x1b")
        restored = app.frame(mark, b"1/2")
        assert SIXEL in restored and b"Codex #" not in restored and b"Claude #" not in restored

        # Opening alerts again verifies acknowledgement. An incoming question
        # must still update the open panel without stealing the reader's keys.
        mark = len(app.output)
        app.key(b"i")
        app.frame(mark, b"No alerts yet")
        mark = len(app.output)
        hook(env, "codex", "PreToolUse", tool_name="request_user_input")
        assert b"Codex #" in app.frame(mark, b"input?")
        mark = len(app.output)
        app.key(b"i")
        app.frame(mark, b"1/2")
        mark = len(app.output)
        app.key(b"d")
        assert SIXEL in app.frame(mark, b"2/2")

        # The same monitor survives the viewer-to-Ink handoff.
        mark = len(app.output)
        app.key(b"\x03", settle=0.35)
        app.wait_for(b"Chapters", start=mark)
        mark = len(app.output)
        app.key(b"i")
        app.wait_for(b"No alerts yet", start=mark)
        hook(env, "claude", "Stop")
        app.wait_for(b"Claude #", start=mark)
        mark = len(app.output)
        app.key(b"\x1b")
        app.wait_for(b"Chapters", start=mark)
        app.key(b"q")
        assert app.proc.wait(timeout=8) == 0
        assert b"private-fixture-" not in app.output
    finally:
        app.close()


def main():
    if not CLI.is_file() or not shutil.which("chafa"):
        raise SystemExit("Build dist/cli.js and install chafa first")
    with tempfile.TemporaryDirectory(prefix="komado-companion-") as tmp:
        root = Path(tmp)
        home = root / ".komado"
        home.mkdir()
        chapter = root / "library" / "PTY Smoke Manga" / "Chapter 1"
        chapter.mkdir(parents=True)
        viewer["write_test_png"](chapter / "page-001.png")
        viewer["write_test_png"](chapter / "page-002.png", width=50)
        (home / "config.json").write_text(json.dumps({
            "localLibraryPaths": [str(root / "library")], "desktopNotifications": False,
        }), encoding="utf8")
        # Keep desktop commands and actual agent binaries off the child's PATH.
        tools = root / "bin"
        tools.mkdir()
        for name in ("node", "chafa"):
            (tools / name).symlink_to(shutil.which(name))
        env = {
            "HOME": tmp, "TMPDIR": tmp, "KOMADO_HOME": str(home), "PATH": str(tools),
            "CI": "false", "TERM": "xterm-256color", "LANG": "C.UTF-8",
            "KOMADO_FORCE_PIXEL": "1", "KOMADO_NO_SMOOTH": "1", "KOMADO_SCROLL_DELTA": "0",
        }
        cli = ["node", str(CLI), "companion"]
        run(env, cli + ["setup", "--terminal", "manual", "--agents", "codex,claude", "--yes"])
        exercise(env)
        assert not list((home / "cache").glob("companion-*"))
        progress = json.loads((home / "progress.json").read_text(encoding="utf8"))
        assert [row["page"] for row in progress.values()] == [1]
        run(env, cli + ["remove", "--yes"])
        assert not (root / ".codex/hooks.json").exists()
        assert not (root / ".claude/settings.json").exists()
    print("Companion CLI and two-provider PTY smoke test passed")


if __name__ == "__main__":
    main()
