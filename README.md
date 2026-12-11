# herdr-ide

A [Herdr](https://herdr.dev) layout for running agent swarms: file tabs in split editor
panes, VSCode-style markdown preview with mermaid diagrams and HTML preview, and each Claude Code / Codex
session's running subagents as a live tree in the agents sidebar.

![herdr-ide](preview.png)

## Install

Needs Herdr, `python3` and (for diagrams) Node/npm. On a new machine:

```sh
git clone https://github.com/codexceed/herdr-ide.git && python3 herdr-ide/install.py
```

It copies the layout and its five mods into `~/.config/herdr-app`, merges its key
bindings into your `keys.json`, installs `@mermaid-js/mermaid-cli` if `mmdc` is missing,
runs `herdr-app check` on each mod and switches the window to the layout. If Herdr isn't
running (or has never run), it opens on the layout the next time it starts.

- Rerunning updates in place; older copies go to `~/.config/herdr-app/backups/`.
- A key you already use for something else is kept and reported (`--replace-keys` takes it).
- `--no-mermaid`, `--no-switch`, `--no-check`, `--home <dir>` adjust the steps.
- `python3 install.py --uninstall` removes it again and switches back to `main`.

Switch layouts any time with ctrl-shift-l (or Settings → Look).

Releases are tags: every merge to `main` is tagged `vX.Y.Z` with notes on the
[Releases](https://github.com/codexceed/herdr-ide/releases) page. Pin one with
`git checkout v0.6.0` (or a submodule at that tag).

### Optional: exact Claude sessions

Each Claude terminal is matched to its session through the record Claude Code keeps
for every running process (`~/.claude/sessions/<pid>.json`). That record isn't a
documented interface, so if it's missing the sidebar guesses the newest session in the
folder that no other terminal shows. For a match that never guesses, add this to the
`"SessionStart"` list in `~/.claude/settings.json`:

```json
{ "hooks": [ { "type": "command", "command": "python3 ~/.config/herdr-app/mods/ide-agents/claude_hook.py", "timeout": 5 } ] }
```

### What it touches

No network access of their own (an HTML preview loads whatever the page itself links to;
opening a `.gsheet` asks Google for that one sheet).
The mods run local programs and read outside their folder:

- `ide-editor` reads the files you open and runs `mmdc` + `sips` to render diagrams into
  `~/.config/herdr-app/data/ide-mermaid/`, and `node` + headless Chrome (mermaid-cli's
  puppeteer) to render HTML previews into `~/.config/herdr-app/data/ide-html/`; **Open in
  browser** runs `open -b <your default browser>` (`xdg-open` on Linux). Images a Markdown
  page shows on their own line (`![](…)`, `<img>`, `<picture>`) are copied into
  `~/.config/herdr-app/data/ide-images/` (with `hc exec … cat` from another machine) and sized
  by `python3 image_size.py`.
- `ide-files` runs `sh` to list folders and `git status` for change marks; **Download** runs
  `hc exec --on <machine> cat <file>` (or `cat` for a local file) into `~/Downloads` or the
  folder you pick.
- `ide-editor` runs `python3 xlsx_read.py` (stdlib only) to read workbooks; one on another
  machine is first copied to `~/.config/herdr-app/data/ide-sheets/` with `hc exec … cat`,
  and checked for changes every 3 s with `stat`. A `.gsheet` stub makes one request to
  `docs.google.com` to export that sheet as `.xlsx`.
- `ide-open` runs `git ls-files` (outside a repo `rg --files` or `find`), `hc read` on the
  tab's terminals, and `sh` to check which printed paths exist.
- `ide-agents` runs `python3 swarm.py`, which reads `~/.claude/projects/` and opens
  `~/.codex/*.sqlite` read-only.

## Use

| Do | How |
| --- | --- |
| Open a file as a tab | Click it in **Files** (tab bar → Files) |
| Go to a file | ⌘P: fuzzy-find in the terminal's git repo; with no query it lists files the tab's terminals printed (⌘P, Enter opens what an agent just mentioned); `/…` or `~/…` opens any path. Herdr's tab picker moves to ⌥⌘P |
| Files side by side | ⌘\\ or the split button in an editor pane |
| Download a file (also from an SSH machine) | Right-click it in **Files** or its editor tab: **Download** saves to `~/Downloads` (`name (1).ext` if taken), **Download to…** asks for a folder |
| Close a file tab | × , middle-click, or ⌘W in the editor pane |
| Edit a file | Type in the source view; ● on the tab marks unsaved edits, ⌘S saves (also over SSH). A file changed on disk since you opened it is never overwritten; closing a tab with edits warns once |
| View a spreadsheet | Open an `.xlsx` / `.xlsm` (also over SSH): an Excel-style grid with the formula bar, frozen panes, merged cells, formats and colors, and sheet tabs along the bottom. Click a cell or use the arrows, Tab, Enter and Page Up/Down; ⌘C copies the cell. A Google Drive `.gsheet` shows the sheet if it's shared by link, else an **Open in Google Sheets** button |
| Markdown or HTML preview ⇄ source | ⌘⇧V or the `</>` button |
| Use an HTML page interactively | The ↗ button (HTML files): opens it in your default browser |
| Find in a terminal | ⌘F: Herdr's find bar searches the screen and history, highlights each hit and scrolls to it; Enter / Shift-Enter or its arrows step |
| Find in a file | ⌘F in an editor pane: the header turns into a find bar listing every match; ↑↓ steps, Enter copies the line, Esc closes. Over a rendered Markdown page it highlights each hit in the page and Enter / Shift-Enter step to it |
| Split terminals / agents | ⌘D (right), ⌘⇧D (down) |
| Watch a swarm | Subagents appear under their agent while they run |
| See which agent needs you | A pane's header lights up blue when its agent finishes and red when it asks you something |
| Tell agents apart | Right-click an agent row: **Rename tab** (each agent's own **Rename** once Herdr ships `pane.rename`), or pick a color: its row's border and the right side of its pane header. The focused row lights up with a halo |

See [RECIPE.md](RECIPE.md) for exactly what each part does and how it's built.

## Develop

`layouts/` and `mods/` are the installed files. Edit them here, rerun `install.py`, and
check `herdr-app status`. Tests: `python3 -m unittest discover -s tests`.
Versions: `release.py` picks the next tag from the commit subjects since the last one
(`feat`, or `type!:`, bumps the minor; anything else the patch), and
`.github/workflows/release.yml` tags and publishes it, so write conventional commit titles.
`preview.png` is rendered from `preview.html` (a mock-up, no real data):

```sh
"$(ls -d ~/.cache/puppeteer/chrome-headless-shell/*/chrome-headless-shell-*/chrome-headless-shell | head -1)" \
  --headless --hide-scrollbars --window-size=1600,1000 --screenshot=preview.png "file://$PWD/preview.html"
```
