// A lazy file browser for the focused pane's folder. Clicking a file opens it as a tab in an
// editor group (mods/ide-editor): the current Herdr tab's most recently used one, else a new
// group split to the right of the focused pane.
// Right-clicking a file (here or on an editor tab) opens this mod as a popup menu
// (props().fileMenu = { path, on }) to download it to this computer or copy its path.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, shared, setShared, run, home, props, openOverlay, closeOverlay, notify, pickFolder } from "herdr";

const GROUPS = "ide-editor.groups", ACTIVE = "ide-editor.active";
function openFile(path, on) {
  const groups = JSON.parse(JSON.stringify(shared(GROUPS) ?? {})), tab = focused()?.tab;
  const here = Object.entries(groups).filter(([, g]) => g.open && g.tab === tab).sort((a, b) => (b[1].used ?? 0) - (a[1].used ?? 0));
  let gid = shared(ACTIVE);
  if (!here.some(([id]) => id === gid)) gid = here[0]?.[0];
  const fresh = !gid;
  if (fresh) gid = "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const g = groups[gid] ??= { tabs: [], active: null, preview: [], open: false, tab };
  const k = `${on ?? ""}:${path}`;
  if (!g.tabs.some(t => `${t.on ?? ""}:${t.path}` === k)) {
    const i = g.tabs.findIndex(t => `${t.on ?? ""}:${t.path}` === g.active);
    g.tabs.splice(i < 0 ? g.tabs.length : i + 1, 0, { path, on: on ?? null });
  }
  g.active = k; g.used = Date.now();
  setShared(GROUPS, groups); setShared(ACTIVE, gid);
  if (fresh) run("pane.split", { direction: "right", mod: "ide-editor", props: { group: gid, seed: { tabs: [{ path, on: on ?? null }], active: k } } });
}

// Download: copy a file (on another machine: through `hc exec --on <machine> cat`, byte for
// byte) into a folder here, never over an existing file: "name (1).ext" instead. It lands as
// .part first, so a failed copy leaves nothing half-written. Prints where it landed.
const DOWNLOAD = `d=$3; mkdir -p "$d" || exit 1
n=\${2##*/}; s=\${n%.*}; e=\${n#"$s"}; [ -z "$s" ] && { s=$n; e=; }
out=$d/$n; i=1
while [ -e "$out" ] || [ -e "$out.part" ]; do out="$d/$s ($i)$e"; i=$((i+1)); done
if [ -n "$1" ]; then hc=$(command -v hc || echo "$HOME/.local/bin/hc"); "$hc" exec --on "$1" --timeout 600 cat -- "$2" > "$out.part"
else cat -- "$2" > "$out.part"; fi || { rm -f "$out.part"; exit 1; }
mv "$out.part" "$out" && printf %s "$out"`;
const tilde = p => p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p;

async function download(path, on, dir) {
  const name = path.split(/[\\/]/).pop();
  const fail = body => notify({ title: `Couldn't download ${name}`, body, level: "error" });
  if (window()?.platform === "windows") return fail("Downloading needs sh, which Windows doesn't have");
  try {
    const r = await exec("sh", ["-c", DOWNLOAD, "download", on ?? "", path, dir ?? `${home()}/Downloads`], { timeout: 600000 });
    if (r.code !== 0) return fail(r.stderr.trim() || `exit ${r.code}`);
    notify({ title: `Downloaded ${name}`, body: tilde(r.stdout), level: "success", timeout: 4000 });
  } catch (e) { fail(String(e?.message ?? e)); }
}

// ide-editor's tabs open the same popup with the same call (keep its height in sync).
function openFileMenu(path, on) {
  openOverlay({ mod: "ide-files", kind: "popup", width: 230, height: 170, props: { fileMenu: { path, on: on ?? null } } });
}

// Copy relative path: relative to the file's git repo, else to the space's folder (when the
// space is on the file's machine), else the absolute path (with ~ for this computer's home).
const under = (path, root) => root && path.startsWith(root.replace(/\/+$/, "") + "/") ? path.slice(root.replace(/\/+$/, "").length + 1) : null;
async function relativePath(path, on) {
  const dir = path.replace(/[\\/][^\\/]*$/, "") || "/";
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir, on }).catch(() => null);
  const space = spaces().find(s => s.active);
  return (top?.code === 0 ? under(path, top.stdout.trim()) : null)
    ?? ((space?.machine ?? null) === (on ?? null) ? under(path, space?.folder) : null)
    ?? (on ? path : tilde(path));
}

// A mod pane (an editor) has no folder: show the tab's last focused terminal's instead.
const lastTerminal = new Map(); // tab -> pane
function location() {
  const space = spaces().find(s => s.active), f = focused();
  let pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  if (pane?.mod) {
    const terminals = panes().filter(p => p.tab === pane.tab && p.terminal && p.cwd);
    pane = terminals.find(p => p.pane === lastTerminal.get(pane.tab)) ?? terminals[0] ?? null;
  } else if (pane) lastTerminal.set(pane.tab, pane.pane);
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  if (!on && window()?.platform === "windows") {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Reparse points keep directory attributes even when dangling; check their target.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replaceAll("'", "''") + "'"]);
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  }
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    if (props()?.fileMenu) {
      const { path, on } = props().fileMenu;
      cx.spawn(async cx => { this.relative = await relativePath(path, on).catch(() => path); cx.notify(); });
      return;
    }
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : openFile(`${this.root}/${path}`, this.on))
        .when(!entry.dir, el => el.on_mouse_down("right", () => openFileMenu(`${this.root}/${path}`, this.on)))
        .child(entry.dir ? svg(`mods/ide-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/ide-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  fileMenu(t) {
    const { path, on } = props().fileMenu, name = path.split(/[\\/]/).pop();
    const item = (id, icon, label, act) => h_flex().id(id).h(31).px(8).gap(9).rounded(7).items_center().cursor_pointer()
      .text_color(t.foreground).hover(el => el.bg(t.hover))
      .on_click((_e, cx) => { act(cx); closeOverlay(props().overlay); })
      .child(svg(`mods/ide-files/${icon}.svg`).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().child(label));
    return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).truncate().child(on ? `${name} · ${on}` : name))
      .child(item("file-download", "download", "Download", () => download(path, on)))
      .child(item("file-download-to", "folder-down", "Download to…", async () => {
        const dir = await pickFolder({ prompt: "Download here" });
        if (dir) download(path, on, dir);
      }))
      .child(div().h(1).mx(4).my(4).bg(t.border))
      .child(item("file-copy-relative", "copy", "Copy relative path", cx => {
        // Clicked before git answered (a slow machine): fall back to the absolute path.
        const text = this.relative ?? path;
        cx.write_to_clipboard(text);
        notify({ title: "Copied relative path", body: text, level: "success", timeout: 1500 });
      }))
      .child(item("file-copy-absolute", "copy", "Copy absolute path", cx => {
        cx.write_to_clipboard(path);
        notify({ title: "Copied absolute path", body: path, level: "success", timeout: 1500 });
      }));
  }

  render(cx) {
    if (props()?.fileMenu) return this.fileMenu(theme());
    if (key() !== this.context?.key) this.refresh(cx);
    const t = theme();
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? "")))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(this.code ? Editor.new(this.code).flex_1().min_h(0) : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
