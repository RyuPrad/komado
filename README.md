# komado

A terminal manga reader. Browse and read from **MangaDex** (online) or your **local
library** (CBZ/CBR/ZIP archives and image folders), rendered straight into the terminal
with [Ink](https://github.com/vadimdemedes/ink).

```
 komado
 a terminal manga reader · MangaDex + local files

  › Search MangaDex      online catalog
    Popular on MangaDex   most followed
    Local library         your CBZ / folders
    Continue reading      resume
    Settings              reading & library
    How to use Komado     ? for help
    Quit
```

## Start reading

1. [Install Komado](#install) and run `komado`. The first launch offers a three-part guide. Press `Enter` to continue or `Esc` to skip. Reopen **How to use Komado** from Home anytime.
2. Use `↑` and `↓` to pick **Search MangaDex** or **Popular on MangaDex**. Press `Enter` to choose a title, then a chapter. For your own files, add a folder under **Settings → Library** and open **Local library**.
3. Scroll with the wheel. **Left-click anywhere in the reading area** to turn the page, even halfway down. The margins count too. On a chapter’s last page, one click opens the next chapter if one exists.
4. Press `f` to fit the whole page, `?` for the current controls and `Esc` to go back. Choose **Continue reading** to resume later.

Want to keep an eye on Codex or Claude Code? [Set up Companion](#companion-mode) once to open Komado beside your agent.

## Features

- **Two sources, one reader.** MangaDex and local files are normalized into a single
  shape, so search / details / reader / progress treat them identically.
- **Image rendering with graceful upgrade.** A pure-JS Unicode half-block renderer works
  in any 24-bit terminal; if [`chafa`](https://hpjansson.org/chafa/) is installed it’s
  auto-used for sharper output. Falls back automatically if anything goes wrong.
- **Reader UX.** Vertical scroll for tall pages, page/chapter navigation, fit-to-screen
  toggle, runtime renderer switching, and prefetch of the next page - on a chapter's
  last page, the next chapter's first page.
- **Page cache.** MangaDex pages you've read are kept on disk (512 MB by default,
  least recently read evicted first), so re-reading a chapter doesn't download it
  again. Change the size, turn it off, or clear it in **Settings → Storage**.
- **Reading progress.** Where you left off is saved per manga and resumable from
  *Continue reading*.
- **Sign in to MangaDex (optional).** Log in to browse your **followed library**, see
  which chapters you've already read, and **sync progress back** - finishing a chapter
  marks it read on MangaDex. Reading itself needs no account.
- **Offline-friendly.** Point it at folders of `.cbz`/`.zip` or loose images.

## Requirements

- Node.js **≥ 20.9** (developed on Node 22).
- A 24-bit-color terminal (most modern ones).
- Optional but recommended: **`chafa`** for higher-fidelity rendering.
  - Debian/Ubuntu: `sudo apt install chafa` · macOS: `brew install chafa`

## Install

For a native terminal with Node.js installed, run `npm install -g komado` and then `komado`. Companion is optional. Installing the package leaves your terminal and agent settings alone.


**macOS / Linux** - one line fetches the latest, builds it, and drops a `komado`
launcher on your PATH:

```bash
curl -fsSL https://raw.githubusercontent.com/RyuPrad/komado/main/install.sh | bash
```

Then just type **`komado`**. Re-run that same command any time to update. It needs
`git`, **Node ≥ 20.9**, and `npm`; it installs to `~/.local/share/komado` with the
launcher in `~/.local/bin` (override via `KOMADO_APP_DIR` / `KOMADO_BIN_DIR`).

**npm (any platform)** - komado is also published on
[npm](https://www.npmjs.com/package/komado). With **Node ≥ 20.9** installed:

```bash
npm i -g komado            # install, then run `komado`
npm i -g komado@latest     # update
komado companion remove    # if configured, remove hooks and shortcut first
npm uninstall -g komado    # remove (your ~/.komado data stays)
```

Depending on how Node was installed, a global install may need `sudo` on Linux. In
Windows PowerShell, see the `npm.cmd` note below.

**Windows** - one line installs Node.js for you (via `winget`) if it's missing,
then komado, leaving a native `komado` command on your `PATH`. It works from
**both CMD and PowerShell**, including machines where PowerShell script execution
is disabled. The temporary `Bypass` applies only to the installer process; it does
**not** change your system or user execution policy:

```
powershell -NoProfile -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/RyuPrad/komado/main/install.ps1 | iex"
```

If your PowerShell policy already allows scripts, the shorter native syntax also
works:

```powershell
irm https://raw.githubusercontent.com/RyuPrad/komado/main/install.ps1 | iex
```

Already have **Node ≥ 20.9**? The installer is still recommended because npm creates
PowerShell `.ps1` command shims that Restricted-policy machines refuse to run. If
you install manually, use `npm.cmd i -g komado` and launch with `komado.cmd` from
PowerShell. CMD can use the normal `npm i -g komado` / `komado` commands.

> Note: the short `irm … | iex` form is PowerShell-only - in **CMD** it prints
> `'irm' is not recognized`. Use the longer one-liner above (which works in both),
> or run the installer from PowerShell.

Don't use the `curl … | bash` line on Windows - under **Git Bash** or **WSL** it
installs a launcher that only runs inside that shell, never from CMD/PowerShell.

To read *inside* **WSL**, do install komado there with that line (it needs Node ≥ 20.9
inside WSL). WSL also sees the Windows install's `komado` command on its `PATH`, but
Linux Node can't load that copy's Windows image library (since 0.1.9 komado explains
this instead of crashing). `type -a komado` shows which copy runs first.

**Removing Komado**. Run `komado companion remove` before uninstalling, moving a checkout or deleting your data. For the shell installer, **Settings → Advanced → Uninstall komado…** removes the managed integrations, installer files and all of `~/.komado`, including progress and login. Type `uninstall` to confirm. Use npm to remove an npm installation.

### From source (for development)

```bash
npm install     # also builds dist/ via the prepare script
npm start       # rebuilds, then launches the reader
```

The UI is JSX, transpiled to `dist/` by esbuild (`npm run build`). Check what your
terminal supports and where state is stored:

```bash
npm run doctor
```

Render a single image (path or URL) at the best fidelity your terminal allows - handy
for testing sixel/kitty terminals:

```bash
node dist/cli.js render ./cover.jpg
node dist/cli.js render https://example.com/page.png 100
```

## Companion mode

Keep your agent running in its own pane. Komado opens in a second pane on the right. You can still see the agent working and switch back to type, approve or interrupt normally.

1. In the environment where you run your agents, use a second shell to run `komado companion setup`. For WSL, install and run it inside the same distribution. With a development checkout, use `node dist/cli.js companion setup` after building.
2. Check the detected terminal, agents, command and file paths. Press `y` to apply. Setup makes dated `.before-…` backups of files it changes. A conflict stops setup and prints a snippet for manual configuration when available.
3. Reload your terminal configuration. Check `/hooks` in [Codex](https://learn.chatgpt.com/docs/hooks) and [Claude Code](https://code.claude.com/docs/en/hooks) and review the new commands. If your current session has not loaded them, restart or resume it. Use up-to-date agent versions with hooks enabled.
4. From the active agent pane press **Ctrl+Alt+K**. In tmux press **prefix, then Shift+K**. You can also split a window yourself and run `komado companion` in the new pane. Plain `komado` runs without monitoring.

### Which Settings menu is open?

The Settings heading shows the mode and version. **Standalone** puts your library, MangaDex and storage near the top. **Companion** adds **Notifications** with the listener status and pending alerts. Both modes share preferences when they use the same Komado home. Select a switch to save it immediately. Terminal shortcuts and agent hooks have a separate review step.

If the modes show different versions, compare `komado --version` with the version in the shortcut pane. A shortcut can point at a development checkout while your shell runs a separate installation.

### Change the split

In either mode, open **Settings → Companion setup**. Choose a terminal to see **Launch shortcut** and **Starting width** (20–80%, default 60%). These apply to new splits. Select the agents whose hooks you want to use. Choose **Review and apply setup**, read to the end and press `y` to save. Use the terminal’s pane controls to resize while reading. Komado keeps the current page and adjusts the scroll position.

| Terminal | Switch focus | Resize |
|---|---|---|
| [Windows Terminal](https://learn.microsoft.com/en-us/windows/terminal/panes), including WSL | Alt + arrow | Alt + Shift + arrow |
| [Kitty](https://sw.kovidgoyal.net/kitty/overview/) 0.36+ with the splits layout enabled | Ctrl + Shift + [ or ] | Ctrl + Shift + R |
| [WezTerm](https://wezterm.org/config/default-keys.html) | Ctrl + Shift + arrow | Ctrl + Shift + Alt + arrow |
| [tmux](https://man.openbsd.org/tmux) | Prefix, then arrow | Prefix, then Ctrl + arrow |

These are terminal defaults. tmux normally uses Ctrl+B as its prefix. Reload its active configuration after setup or start a new server. Custom WezTerm Lua or existing key tables may require adding the printed snippet by hand. For other terminals, choose **manual** and use your normal split command.

### Alerts and privacy

Companion listens for new hook events from **all connected local sessions** sharing the same Komado home, including agents in other windows. If you reopen Companion within 15 minutes of a prompt it observed, the working badge can return immediately. Reopening does not replay desktop notifications. A turn that started while no reader was listening may stay quiet until the next event. The badge shows the highest priority session and a short identifier. Working sessions appear only in the badge, so the alerts list can still be empty. A request for input or approval, or a finished turn, also requests a desktop notification. Press **`i`** to review pending alerts and **`Esc`** to acknowledge them. Reply in the agent pane. Some prompts have no hook event and are visible only in that pane.

**Settings → Companion setup → Check connections** reads the saved shortcut and hook files, checks for agent commands on PATH and looks for recent listeners. It cannot verify hook approval or prove an agent is running. Use **Review and apply setup** to preview changes.

In Companion, open **Settings → Notifications**. Choose which events appear in the alert list and whether to show a badge or send desktop notifications. You can also send a test notification. In standalone, **Settings → Advanced → Companion alerts** edits the same preferences without starting a listener. Linux desktops need `notify-send` and a notification service. macOS uses `osascript`. Windows and WSL use Windows PowerShell. Check system notification permissions and focus settings if the test is silent. Badges work independently.

The hooks run locally. Komado stores only temporary event metadata such as provider, time, event type and hashed identifiers in the Companion cache. It never saves prompts, answers or transcripts. Closing Companion stops the listener. The hooks stay installed until you remove them. Setup backs up existing agent settings alongside their originals, so keep those backups private.

### Setup commands and troubleshooting

```bash
komado companion setup --dry-run
komado companion setup --terminal windows-terminal --width 55 --shortcut ctrl+alt+m
komado companion setup --terminal tmux --shortcut prefix+K --agents codex,claude
komado companion setup --terminal manual --agents claude
komado companion doctor
komado companion remove
```

Each setup replaces Komado’s managed selection. Use `--terminal auto` to detect the terminal, or select `kitty`, `wezterm`, `tmux`, `windows-terminal` or `manual`. Use `--agents auto` to detect both CLIs on PATH, or `--agents none` for just the shortcut. Run `komado companion setup --help` for all flags. Run setup again after changing the Node or Komado installation path.

- **Wrong Windows Terminal profile or install**. Set `KOMADO_WT_SETTINGS` to the full path of the desired Windows Terminal `settings.json`. From WSL, use the Linux path to that file.
- **WSL says `--distribution: command not found`**. Run `komado companion setup` again inside WSL with the updated build. Close the failed pane with Ctrl+D and use the shortcut to open a fresh one.
- **No alerts**. Check `komado companion doctor`, hook trust and **Settings → Notifications**. Check that the agent and reader share `KOMADO_HOME` if you changed it.
- **Blank artwork in a multiplexer**. Run `komado doctor` inside the new pane. On Linux or macOS, try `KOMADO_NO_PIXEL=1 komado companion` to force the character-cell reader.

## Keys

| Context | Default keys | Action |
|---|---|---|
| Menus and reader | `?` / `i` | Show shortcuts / agent alerts outside text fields |
| Lists | `↑`/`↓` or `k`/`j`, `g`/`G`, `PgUp`/`PgDn` | Move, jump to first/last, move a screen |
| Lists | `Enter`, `Esc` | Open or change, go back |
| Search / My Library | `/`, `r` | Focus search (Search only), retry failed requests outside input |
| Chapter list | `r` | Resume saved chapter |
| Reader | Left click, mouse wheel | Next page, scroll |
| Reader | `↑`/`↓` or `k`/`j`, `g`/`G`, `PgUp`/`PgDn` | Scroll, jump to top/bottom, move a screen |
| Reader | `←`/`→` | Previous/next page (`a`/`d` in pixels, `h`/`l` in cells) |
| Reader | `Space` | Scroll down, then advance to the next page |
| Reader | `n` / `p` | Next / previous chapter |
| Reader | `f` | Toggle whole-page fit |
| Cell reader | `r` | Cycle renderer |
| Global | `q` | Quit Komado or leave the pixel viewer |

Press `/` to edit a search. `Enter` submits, and `Esc` cancels the draft. Returning from a title restores the query, loaded pages and selection. In text fields, use Left/Right to move, Home/End to jump, Backspace to erase the previous character and Delete to erase the next one.

**Settings → Keyboard shortcuts** lists the current keys. Select an action, press `1` for the primary key or `2` for an alternate, then press the new key. Use Backspace for a named key like Esc. Conflicting keys are flagged. Choose `d` to remove an alternate or `r` to restore one action. **Restore all in-app shortcuts** and `komado shortcuts reset` leave the terminal launch shortcut alone. Text fields keep their normal editing keys.

**Settings → Reading** shows this terminal’s reader, mouse controls and starting fit. Sixel offers smooth scrolling in width mode. The cell reader lets you choose a renderer when Chafa is available. Defaults for other terminals and controls overridden by environment variables are in **Advanced**. Mouse input requires a terminal that forwards SGR mouse reports. Dragging, clicking the status bar and clicking during loading leave the page unchanged. Set `KOMADO_NO_MOUSE=1` to disable mouse capture entirely.

## Rendering quality

Readable text needs real pixels. At startup the app probes your terminal (run
`npm run doctor` to see the result):

- **sixel or kitty graphics supported** → opening a chapter launches a
  full-resolution **pixel viewer** (chafa straight to the terminal). It renders
  full-width with vertical pan by default; press `f` to toggle whole-page fit.
  Keys: `←`/`→` or `a`/`d` page · `↑`/`↓` pan · `n`/`p` chapter · `f` fit · `q` back.
- **neither** → the in-Ink **cell reader** is used (Unicode half-blocks, or
  chafa symbols when available). Fine for art, coarse for small lettering -
  that's the hard ceiling of character-cell rendering.

Terminals with pixel support include kitty, WezTerm, Ghostty, foot, recent
Windows Terminal (≥ 1.22), and VS Code's terminal (with image support enabled).

## MangaDex account (optional)

Reading from MangaDex needs **no account**. Signing in only adds personalization:

- **My Library** - browse the manga you follow on MangaDex.
- **Read-markers** - chapters you've already read are marked in the chapter list.
- **Progress sync** - finishing a chapter pushes a read-marker back to MangaDex.

MangaDex uses OAuth2 **personal clients**, so logging in is a one-time setup:

1. On [mangadex.org](https://mangadex.org) → **Settings → API Clients**, create a
   personal client and note its **client ID** and **client secret**. (A new client may
   need staff approval before it works.)
2. In the app: **Settings → MangaDex → Log in to MangaDex…**, then enter the client id/secret plus
   your MangaDex username and password.

The session is **durable** - it requests an `offline_access` token and persists it, so
you stay logged in across restarts until you explicitly **log out** (Settings). Only the
client id/secret + refresh token are stored, in `~/.komado/credentials.json` (mode
`600`); your password is never written to disk. Toggle write-back any time with
**Settings → MangaDex → Sync reading progress**. Each window checks that setting before
sending or retrying a completion. If another window is refreshing your login, give it
a moment and retry. If the reader says a chapter changed, reopen it to load the new
page list. Your last successfully displayed page remains in local history.

## Local library layout

Add library folders in **Settings → Library → Add library path…**. Within a library folder:

```
My Library/
  Berserk/                 # folder = a manga
    Chapter 1/             #   image subfolder = a chapter
      001.jpg 002.jpg …
    Chapter 2.cbz          #   …or a .cbz/.zip = a chapter
  One Shot.cbz             # a standalone .cbz = a single-chapter manga
```

Pages and chapters are ordered naturally (`2` before `10`), including folders and archives in the same series. Both `.cbz`/`.zip` and `.cbr`/`.rar`
archives are supported (RAR via the WASM `node-unrar-js`, no system binary needed).

Offline folders stay in the library. Available titles still appear with a warning for unavailable folders. Reconnect the drive or check its permissions, then press `r` in Local library to scan again. You can also select a path in **Settings → Library** and press Enter to recheck it.

## Where state lives

Komado stores its own runtime data under `~/.komado/` (override with `KOMADO_HOME`):

- `config.json` - preferences, library paths, shortcuts and managed integration records
- `progress.json` - reading progress shared by local windows. For the same title, the most recently displayed new page wins, including a deliberate move backward. A resize or scroll leaves that position alone.
- `credentials.json` - MangaDex login (client id/secret + refresh token; mode `600`)
- `cache/pages/` - downloaded MangaDex pages (the page cache; safe to delete)
- `cache/` - scratch space for the renderer

## Architecture

The layering mirrors a route→controller→service→db backend, adapted for a TUI:

```
cli.js → app.js (screen stack) → screens → hooks/state → sources/* → HTTP | filesystem
                                     └──────────────→ render/* (image → terminal)
```

- **`src/sources/*`** - each source (`mangadex`, `local`) implements the same interface
  (`search`, `getManga`, `listChapters`, `getPages`, `loadPageBuffer`) and returns the
  unified `{ data, pagination, meta }` envelope. The only source-specific seam is
  `loadPageBuffer`, which resolves raw bytes.
- **`src/domain/shape.js`** - the unified `Manga`/`Chapter` contract.
- **`src/render/*`** - capability detection + half-block (`sharp`) and `chafa` backends
  behind one `renderInline()` dispatcher, with half-block as the always-works fallback.
- **`src/lib/*`** - cross-cutting utilities ported from a server toolkit:
  `fetchWithBackoff` (retries 429/5xx + timeout), `createCache` (TTL + negative caching
  + stampede protection), `AppError`/typed errors, the response `envelope`.
- **`src/components/*` + `src/hooks/*`** - Ink UI. Effects use a cancelled-flag/abort
  guard against out-of-order responses, and reading progress writes are debounced.

## Development

UI is plain JSX in `.js` files, transpiled to `dist/` by esbuild (a small
`scripts/build.mjs` does a transpile-only, structure-preserving build - no bundling,
so package imports stay external).

```bash
npm run build    # src/ → dist/  (esbuild, JSX automatic runtime)
npm run lint     # ESLint 9 (flat config, eslint-plugin-react + react-hooks)
npm test         # Vitest: lib/source unit tests + an ink-testing-library UI test
```

`npm test` covers the cache, backoff, envelope, natural sort, MangaDex normalization,
MangaDex auth (token refresh, offline-scope fallback, session handling) and the authed
source methods, the local source (folder + `.cbz` + `.cbr`), and an end-to-end UI walk
(home → local manga → reader) via ink-testing-library. The `.cbr` test is skipped
automatically where the `rar` binary isn't available.

After building, run `python3 -I test/integration/pty-viewer.py` and
`python3 -I test/integration/pty-companion.py` on Linux with chafa. They exercise
the terminal readers, mouse input and simulated agent hooks in isolated homes.

## Legal

Uses the public MangaDex API for personal reading. Respect MangaDex’s
[terms](https://api.mangadex.org/docs/) and rate limits, and support official releases
where available.

## License

[MIT](LICENSE)
