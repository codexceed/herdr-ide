// An editor group: a pane holding a stack of file tabs, like a VSCode editor group.
// Open several side by side (split button / cmd-\) to see files next to each other.
//
// State lives in shared("ide-editor.groups")[props().group]:
//   { tabs: [{ path, on }], active: key, preview: [key], tab, open, used, pane? }
// The Files panel (mods/ide-files) adds tabs to the most recently used group of the
// current Herdr tab, or splits a new group to the right.
// Commands (keys.json): ide-editor.markdown (cmd-shift-v: markdown or HTML preview), .split (cmd-\), .close (cmd-w),
// .save (cmd-s: write the source view's edits back to the file, on its own machine).
// Find (cmd-f) lives in the pane header (mods/ide-pane); this pane lists its matches.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, ScrollHandle } from "gpui-base";
import { props, shared, setShared, focused, panes, run, exec, readTextFile, writeTextFile, notify, theme, settings, appHome, home, nextCommand, openOverlay } from "herdr";
import { isSheet, sheetView, initialView, scrollBy, moveSel, cellContent } from "./sheet.js";
import { blocks, blockGap, shown, hits } from "./find.js";

const KEY = "ide-editor.groups", ACTIVE = "ide-editor.active", MOD = "ide-editor", FIND = "ide-find";
// The preview's find count for the header's bar: { [pane]: { file, query, count } }.
const HITS = "ide-find.preview";
// Unsaved edits of the shown file while the header's find bar is open, so the bar searches them
// and not the file on disk: { [pane]: { file, text } }.
const DRAFT = "ide-editor.draft";
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const keyOf = t => `${t.on ?? ""}:${t.path}`;
const nameOf = path => path.split(/[\\/]/).pop();
const isMarkdown = path => /\.(md|markdown|mdx)$/i.test(path ?? "");
const isHtml = path => /\.(html?|xhtml)$/i.test(path ?? "");
const canPreview = path => isMarkdown(path) || isHtml(path);
const newId = () => "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const all = () => JSON.parse(JSON.stringify(shared(KEY) ?? {}));
const blank = () => ({ tabs: [], active: null, preview: [], open: false });

// Front matter is hidden in the preview, as VSCode does.
const body = text => text.replace(/^(---|\+\+\+)\r?\n[\s\S]*?\r?\n\1[ \t]*(\r?\n|$)/, "");

// Mermaid: each ```mermaid block is rendered once by mermaid-cli (mmdc) to a PNG, cached by content + theme.
const MERMAID_DIR = "data/ide-mermaid", MERMAID_SCALE = 2;
const hash = text => { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193); return (h >>> 0).toString(16) + text.length.toString(16); };
const MMDC = `set -e; mkdir -p "$(dirname "$2")"
if [ ! -s "$2" ]; then tmp="$2.$$.mmd"; printf '%s' "$1" > "$tmp"
  mmdc -q -i "$tmp" -o "$2.$$.png" -t "$3" -b transparent -s ${MERMAID_SCALE} >&2 || { rm -f "$tmp" "$2.$$.png"; exit 1; }
  rm -f "$tmp"; mv "$2.$$.png" "$2"; fi
sips -g pixelWidth -g pixelHeight "$2" | awk '/pixel/ {print $2}'`;
// Splits the page into Markdown, ```mermaid blocks and image blocks (a line holding only
// ![alt](src), <img> or <picture>), which TextView doesn't draw. Fences follow CommonMark (up to
// 3 spaces in, closed by at least as many of the same mark); an image indented 4+ spaces is an
// indented code example, so other fences and code stay Markdown, images and all.
const IMAGE_LINE = /^ {0,3}(!\[[^\]\n]*\]\([^)\n]*\)|<img\b[^>]*>)[ \t]*$/i;
const parts = (text, dark = true) => {
  const out = [], lines = text.split("\n");
  let last = 0, pos = 0, fence = null;
  const cut = (start, end, part) => {
    if (start > last) out.push({ md: text.slice(last, start) });
    out.push(part); last = end;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], start = pos;
    pos += line.length + 1;
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) {
        if (fence.mermaid) cut(fence.start, start + line.length, { mermaid: text.slice(fence.body, start) });
        fence = null;
      }
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { mark: open[1], start, body: pos, mermaid: /^mermaid\b/i.test(open[2].trim()) };
      continue;
    }
    const img = line.match(IMAGE_LINE), pic = !img && line.match(/^ {0,3}<picture\b/i);
    if (img) {
      const part = imageOf(img[1], dark);
      if (part) cut(start, start + line.length, part);
    } else if (pic) {
      const close = text.toLowerCase().indexOf("</picture>", start);
      if (close < 0) continue;
      const tagEnd = close + "</picture>".length, nl = text.indexOf("\n", tagEnd), end = nl < 0 ? text.length : nl;
      if (text.slice(tagEnd, end).trim()) continue;
      const part = imageOf(text.slice(start + pic[0].length - "<picture".length, tagEnd), dark);
      if (!part) continue;
      cut(start, end, part);
      i += text.slice(start, end).split("\n").length - 1;
      pos = end + 1;
    }
  }
  if (last < text.length) out.push({ md: text.slice(last) });
  return out;
};
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? m[1] ?? m[2] ?? m[3] : null;
};
// { image: src, alt } for one image block, null when it has no file to show (a URL, data: …).
// <picture> picks its prefers-color-scheme <source> for the theme, else its <img>.
const imageOf = (block, dark) => {
  let src, alt = "";
  const md = block.match(/^!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s)]+))/);
  if (md) { alt = md[1]; src = md[2] ?? md[3]; }
  else {
    const img = block.match(/<img\b[^>]*>/i)?.[0] ?? "";
    alt = attr(img, "alt") ?? ""; src = attr(img, "src");
    for (const tag of block.matchAll(/<source\b[^>]*>/gi))
      if (new RegExp(`prefers-color-scheme\\s*:\\s*${dark ? "dark" : "light"}`, "i").test(attr(tag[0], "media") ?? "")) {
        src = (attr(tag[0], "srcset") ?? "").split(",")[0].trim().split(/\s+/)[0] || src; break;
      }
  }
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
  try { src = decodeURIComponent(src.replace(/[?#].*$/, "")); } catch { /* keep it as written */ }
  return src ? { image: src, alt } : null;
};
// The image file a page names: relative to the page's folder, then "." and ".." folded.
const imagePath = (page, src) => {
  const out = [];
  for (const seg of (src.startsWith("/") ? src : page.replace(/[^/]*$/, "") + src).split("/"))
    if (seg === "..") out.pop(); else if (seg !== "." && seg !== "") out.push(seg);
  return "/" + out.join("/");
};
// Copies an image into the app folder ($3), from the page's machine ($1) when that is another one,
// named by its checksum so a changed file is a new image. image_size.py ($4) prints its name and size.
const IMG_DIR = "data/ide-images";
const IMG = `mkdir -p "$3" || exit 1; t="$3/.$$.part"
if [ -n "$1" ]; then hc=$(command -v hc || echo "$HOME/.local/bin/hc"); "$hc" exec --on "$1" --timeout 120 cat -- "$2" > "$t"
else cat -- "$2" > "$t"; fi || { rm -f "$t"; exit 1; }
[ -s "$t" ] || { rm -f "$t"; echo "empty file" >&2; exit 1; }
ext=$(printf %s "\${2##*/}" | sed -n 's/.*[.]\\([A-Za-z0-9]*\\)$/\\1/p' | tr A-Z a-z)
n="$(cksum < "$t" | awk '{print $1 "-" $2}').\${ext:-img}"; mv "$t" "$3/$n" && exec python3 -I "$4" "$3/$n"`;
const images = new Map(); // shared by every group: "on:path:mtime" -> { state, path, w, h, error }
// mmdc prints the parse error, then a stack trace; keep the error.
const mermaidError = stderr => {
  const lines = stderr.trim().split("\n"), end = lines.findIndex(l => /^\s*at\s|\(\S+:\d+:\d+\)$/.test(l));
  return lines.slice(0, end < 0 ? lines.length : end).join("\n").replace(/^Error:\s*/, "").trim();
};
// Geist, the UI font, ships without bold or italic faces; the system font has both.
const PREVIEW_FONT = ".SystemUIFont";
const diagrams = new Map(); // shared by every group in this mod: hash -> { state, path, w, h, error }

// HTML: mods have no web view, so headless Chrome (puppeteer, from mermaid-cli) lays the page
// out at the pane's width, scripts and all, and the preview shows the PNG. Static: no hover or clicks.
const HTML_DIR = "data/ide-html", HTML_STEP = 20; // re-render when the width moves a step
const SHOT = `m=$(command -v mmdc) || { echo "HTML preview needs @mermaid-js/mermaid-cli (npm i -g), which brings puppeteer" >&2; exit 1; }
pkg=$(dirname "$(dirname "$(readlink -f "$m")")")
NODE_PATH="$pkg/node_modules:$(dirname "$(dirname "$pkg")")" exec node "$@"`;
const pages = new Map(); // hash -> { state, path, w, h, cut, error }
// An edited local page is rendered from a copy; a <base> first in its <head> (or after its
// doctype) keeps its relative links pointing at the file's folder. A page with its own <base> keeps it.
const withBase = (html, dir) => {
  if (/<base\b/i.test(html)) return html;
  const base = `<base href="file://${encodeURI(dir).replace(/[?#]/g, encodeURIComponent)}">`;
  const at = html.match(/<head\b[^>]*>/i) ?? html.match(/^\s*<!doctype[^>]*>/i);
  if (!at) return base + html;
  const end = at.index + at[0].length;
  return html.slice(0, end) + base + html.slice(end);
};
// The default browser, not whatever app owns .html (often an editor): on macOS the https handler.
const BROWSER = `if [ "$(uname)" = Darwin ]; then
  b=$(python3 -c 'import os, plistlib
p = os.path.expanduser("~/Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist")
try: h = plistlib.load(open(p, "rb")).get("LSHandlers", [])
except Exception: h = []
print(next((x.get("LSHandlerRoleAll", "") for x in h if x.get("LSHandlerURLScheme") == "https"), ""))')
  open -b "\${b:-com.apple.Safari}" "$1"
else xdg-open "$1"; fi`;

// Spreadsheets (.xlsx, .xlsm, a Google Drive .gsheet stub): a file on another machine is copied
// here first (hc exec … cat), then xlsx_read.py turns it into JSON for sheet.js. A stat of the
// file every few seconds (size and mtime) decides when to read it again.
const SHEET_DIR = "data/ide-sheets";
const SHEET = `if [ -n "$1" ]; then hc=$(command -v hc || echo "$HOME/.local/bin/hc"); mkdir -p "$(dirname "$3")"
  "$hc" exec --on "$1" --timeout 600 cat -- "$2" > "$3.part" || { rm -f "$3.part"; exit 1; }
  mv "$3.part" "$3"; f=$3; else f=$2; fi
case "$5" in gsheet) exec python3 "$4" --gsheet "$f" "$3.export.xlsx";; *) exec python3 "$4" "$f";; esac`;
const STAT = `stat -c '%s %Y' -- "$1" 2>/dev/null || stat -f '%z %m' -- "$1"`;

// Saving renames a new copy over the file, which would replace a symbolic link with a plain file;
// REAL names the file a link points to, so the save lands there and the link stays.
const REAL = `f=$1; if [ -L "$f" ]; then f=$(readlink -f -- "$f") && [ -n "$f" ] || { echo "Cannot follow the link $1" >&2; exit 1; }; fi`;
// Saving a file on another machine: the text goes to a local file first ($3), then through
// hc's stdin into a temp copy beside the file (keeping its mode), renamed over it in one step.
const SAVE_DIR = "data/ide-save";
const SAVE = `hc=$(command -v hc || echo "$HOME/.local/bin/hc")
"$hc" exec --on "$1" -i --timeout 120 sh -c '${REAL}; t="$f.herdr-save.$$"; cp -p -- "$f" "$t" 2>/dev/null; cat > "$t" || { rm -f "$t"; exit 1; }; mv -f -- "$t" "$f"' save "$2" < "$3"
r=$?; rm -f "$3"; exit $r`;
// Files longer than this open truncated, and so read-only.
const MAX_EDIT = 400000;

// The preview can't set a scroll offset, only reveal a child. To put the page back at y, it adds
// a viewport-tall invisible child at y and reveals it: either edge lands the offset exactly on y.
// A preview is remounted on every tab switch, preview toggle and focus loss (the gen bump), and
// lays out empty until its text is parsed, which drops the offset; RESTORE_MS covers that.
const RESTORE_MS = 1500;
const spotsOf = new Map(); // group id -> its previews' places, kept if the pane's view is rebuilt

export default class EditorGroup extends View {
  init(_props, cx) {
    this.gid = props()?.group ?? newId();
    this.docs = new Map(); // tab key -> { text, code, error, loading }
    this.handle = cx.focus_handle();
    this.mdScroll = ScrollHandle.new(); // the Markdown preview, scrolled to the current find hit
    this.spots = spotsOf.get(this.gid) ?? new Map(); spotsOf.set(this.gid, this.spots); // tab key -> { y, until }: each preview's scroll offset, and a pending restore
    this.mdKey = null; // the preview drawn last frame (tab key + gen), null when none was
    this.pane = this.group().pane;
    this.claimPane = false; // restored background groups must not claim global focus
    this.gen = 0; // bumped when this pane loses focus, to remount the preview's text
    // props.seed = { tabs: [{ path, on }], active?, preview? } fills a brand-new group. Without
    // a group prop (herdr-app check runs init too) nothing is saved until the pane is used.
    const seed = props()?.seed;
    if (props()?.group) this.edit(g => {
      if (seed?.tabs?.length && !g.tabs.length) {
        g.tabs = seed.tabs.map(t => ({ path: t.path, on: t.on ?? null }));
        g.active = seed.active ?? keyOf(g.tabs[0]); g.preview = seed.preview ?? [];
      }
      g.open = true; g.tab ??= focused()?.tab; g.used = Date.now();
    });
    cx.spawn(async cx => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") { this.handle.focus(); this.activate(); }
        else if (shared(ACTIVE) === this.gid) { this.learnPane(); this.command(c, cx); }
        cx.notify();
      }
    });
    cx.timer.every(3000, cx => { this.learnPane(); this.reload(cx); });
  }

  // Our pane id isn't a prop. Short of focus telling us (render), it's the one editor pane in
  // our tab that no other open group owns: a split or a Files click leaves exactly one.
  learnPane() {
    if (this.pane && panes().some(p => p.pane === this.pane)) return;
    const g = this.group(), groups = all();
    const owned = new Set(Object.entries(groups).filter(([id, x]) => id !== this.gid && x.open && x.pane).map(([, x]) => x.pane));
    const free = panes().filter(p => p.mod === MOD && p.tab === g.tab && !owned.has(p.pane));
    if (free.length === 1) { this.pane = free[0].pane; this.edit(x => { x.pane = this.pane; }); }
  }

  async close() {
    this.shareDraft(null);
    for (const d of this.docs.values()) d.code?.release();
    const groups = all();
    if (groups[this.gid]) { groups[this.gid].open = false; setShared(KEY, groups); }
  }

  group() { return { ...blank(), ...(shared(KEY) ?? {})[this.gid] }; }

  edit(fn) {
    const groups = all(), g = { ...blank(), ...groups[this.gid] };
    fn(g);
    groups[this.gid] = g;
    // Forget closed groups beyond the 60 most recent.
    const closed = Object.entries(groups).filter(([, x]) => !x.open).sort((a, b) => (b[1].used ?? 0) - (a[1].used ?? 0));
    for (const [id] of closed.slice(60)) delete groups[id];
    setShared(KEY, groups);
  }

  activate() {
    if (shared(ACTIVE) !== this.gid) setShared(ACTIVE, this.gid);
    this.edit(g => { g.used = Date.now(); });
    this.claimPane = true;
  }

  command(c, cx) {
    const g = this.group(), tab = g.tabs.find(t => keyOf(t) === g.active);
    if (c === "markdown" && tab && canPreview(tab.path)) this.togglePreview(g.active);
    else if (c === "close" && tab) this.closeTab(g.active);
    else if (c === "split" && tab) this.split(tab);
    else if (c === "save" && tab) this.save(tab, cx);
  }

  togglePreview(k) {
    this.edit(g => { g.preview = g.preview.includes(k) ? g.preview.filter(x => x !== k) : [...g.preview, k]; });
  }

  closeTab(k) {
    // Unsaved edits: the first close warns, a second one discards them.
    const doc = this.docs.get(k);
    if (doc?.draft != null && !doc.discard) {
      doc.discard = true;
      notify({ title: `Unsaved changes in ${nameOf(k)}`, body: "⌘S saves them; close again to discard", level: "warning" });
      return;
    }
    this.spots.delete(k);
    this.docs.get(k)?.code?.release(); this.docs.delete(k);
    let empty = false;
    this.edit(g => {
      const i = g.tabs.findIndex(t => keyOf(t) === k);
      g.tabs = g.tabs.filter(t => keyOf(t) !== k);
      g.preview = g.preview.filter(x => x !== k);
      if (g.active === k) g.active = g.tabs.length ? keyOf(g.tabs[Math.min(i, g.tabs.length - 1)]) : null;
      empty = !g.tabs.length;
    });
    this.learnPane();
    if (empty && this.pane && panes().some(p => p.pane === this.pane)) run("pane.close", { pane: this.pane });
  }

  // Open this file in a new group to the right, like VSCode's Split Editor.
  split(tab) {
    const gid = newId(), groups = all(), k = keyOf(tab), g = this.group();
    groups[gid] = { ...blank(), tabs: [tab], active: k, preview: g.preview.includes(k) ? [k] : [], tab: g.tab ?? focused()?.tab, used: Date.now() };
    setShared(KEY, groups); setShared(ACTIVE, gid);
    run("pane.split", { direction: "right", mod: MOD, props: { group: gid }, ...(this.pane ? { pane: this.pane } : {}) });
  }

  load(tab, cx) {
    const k = keyOf(tab);
    const d = this.docs.get(k) ?? { loading: true };
    this.docs.set(k, d);
    d.loading = true;
    if (isSheet(tab.path)) return this.loadSheet(tab, d, cx);
    const fail = message => {
      // Unsaved edits outlive a file that vanished or went unreadable: keep them on screen.
      if (d.draft != null) { d.stale = true; return; }
      d.code?.release();
      d.code = null; d.text = null; d.error = message;
    };
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(tab.path, { on: tab.on });
        if (text === null) { fail("This file is no longer available"); return; }
        if (text.includes("\0")) { fail("Binary file · no text preview"); return; }
        if (text === d.text) return;
        // Changed on disk under unsaved edits: keep the edits; saving reports the conflict.
        if (d.draft != null) { d.stale = true; return; }
        const t = theme(), ext = tab.path.includes(".") ? tab.path.split(".").pop() : "txt";
        d.code?.release();
        d.code = null;
        d.text = text; d.error = null; d.stale = false;
        const cut = text.length > MAX_EDIT;
        d.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: cut,
          value: cut ? text.slice(0, MAX_EDIT) + "\n… (file truncated)" : text,
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        // d.draft holds the edited text while it differs from the file (the preview shows it).
        const code = d.code;
        if (!cut) code.on("change", (_e, cx) => {
          if (d.code !== code) return;
          const v = code.value();
          d.draft = v === d.text ? null : v; d.discard = false;
          cx.notify();
        });
      } catch { fail("Cannot open this file (binary, too large, or unreadable)"); }
      finally { d.loading = false; cx.notify(); }
    });
  }

  loadSheet(tab, d, cx) {
    cx.spawn(async cx => {
      try {
        const st = await exec("sh", ["-c", STAT, "stat", tab.path], { on: tab.on });
        if (st.code !== 0) { Object.assign(d, { book: null, error: "This file is no longer available" }); return; }
        if (st.stdout === d.sig) return;
        const cache = `${appHome()}/${SHEET_DIR}/${hash(`${tab.on ?? ""}:${tab.path}`)}.${tab.path.split(".").pop()}`;
        const r = await exec("sh", ["-c", SHEET, "sheet", tab.on ?? "", tab.path, cache, `${appHome()}/mods/${MOD}/xlsx_read.py`,
          /\.gsheet$/i.test(tab.path) ? "gsheet" : "xlsx"], { timeout: 600000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
        const book = JSON.parse(r.stdout);
        d.sig = st.stdout;
        if (book.error) { Object.assign(d, { book: null, error: book.error, url: book.url ?? null }); return; }
        const old = d.view;
        d.book = book; d.error = null; d.url = book.url ?? null;
        d.view = old && book.sheets[old.sheet] ? old : initialView(book);
      } catch (e) { Object.assign(d, { book: null, error: `Cannot open this workbook: ${e.message ?? e}` }); }
      finally { d.loading = false; cx.notify(); }
    });
  }

  // ⌘S: writes the edits back, unless the file changed on disk since it was read.
  save(tab, cx) {
    const k = keyOf(tab), d = this.docs.get(k);
    if (d?.draft == null || d.saving) return;
    const text = d.draft, was = d.text;
    d.saving = true;
    cx.spawn(async cx => {
      const fail = body => notify({ title: `Cannot save ${nameOf(tab.path)}`, body, level: "error" });
      try {
        if (!tab.on) {
          const real = await exec("sh", ["-c", `${REAL}; printf '%s' "$f"`, "real", tab.path]);
          if (real.code !== 0) throw new Error(real.stderr.trim() || `exit ${real.code}`);
          await writeTextFile(real.stdout || tab.path, text, was);
        } else {
          if (await readTextFile(tab.path, { on: tab.on }) !== was) throw new Error("stale");
          const dir = `${appHome()}/${SAVE_DIR}`, tmp = `${dir}/${newId()}.txt`;
          const made = await exec("mkdir", ["-p", dir]);
          if (made.code !== 0) throw new Error(made.stderr.trim() || `cannot create ${dir}`);
          await writeTextFile(tmp, text, null);
          const r = await exec("sh", ["-c", SAVE, "save", tab.on, tab.path, tmp], { timeout: 150000 });
          if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
        }
        // The buffer may have moved on (or been undone to the old text) while the write ran.
        const now = d.code?.value() ?? d.draft;
        d.text = text; d.stale = false; d.discard = false;
        d.draft = now === text ? null : now;
      } catch (e) {
        const now = await readTextFile(tab.path, { on: tab.on }).catch(() => undefined);
        fail(now !== undefined && now !== was
          ? "It changed on disk since it was opened. Copy your edits, close the tab (twice) and reopen it."
          : String(e.message ?? e));
      } finally { d.saving = false; cx.notify(); }
    });
  }

  // Publishes this pane's unsaved text for the find bar (null withdraws it); writes only on change.
  shareDraft(next) {
    if (!this.pane) return;
    const all = shared(DRAFT) ?? {}, mine = all[this.pane];
    if (mine?.file === next?.file && mine?.text === next?.text) return;
    const copy = { ...all };
    if (next) copy[this.pane] = next; else delete copy[this.pane];
    setShared(DRAFT, Object.keys(copy).length ? copy : null);
  }

  // Arrow keys, Page Up/Down, Home and ⌘C on the shown sheet. True when it took the key.
  sheetKey(e, d) {
    const { key, modifiers: m } = e, size = this.sheetSize;
    if ((m.platform || m.control) && key === "c") return "copy";
    const page = Math.max(1, Math.floor(((size?.height ?? 400) - 80) / 20));
    const moves = { up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1], tab: [0, m.shift ? -1 : 1], enter: [m.shift ? -1 : 1, 0], pageup: [-page, 0], pagedown: [page, 0] };
    if (key === "home") { d.view.sel = { r: d.view.sel.r, c: 0 }; d.view.sx = 0; return true; }
    if (!moves[key]) return false;
    moveSel(d.view, d.book, moves[key][0], moves[key][1], size);
    return true;
  }

  sheet(d, t, cx) {
    return v_flex().id("eg-sheet").flex_1().min_h(0)
      .on_size_change((size, cx) => { if (size.width !== this.sheetSize?.width || size.height !== this.sheetSize?.height) { this.sheetSize = size; cx.notify(); } })
      .child(sheetView({
        book: d.book, view: d.view, size: this.sheetSize, font: PREVIEW_FONT, t,
        onPick: (r, c, cx) => { this.activate(); this.handle.focus(); d.view.sel = { r, c }; cx.notify(); },
        onSheet: (i, cx) => { this.activate(); d.view = { ...initialView(d.book), sheet: i }; cx.notify(); },
        onScroll: (e, cx) => {
          const dx = e.modifiers?.shift ? -e.delta.y : -e.delta.x, dy = e.modifiers?.shift ? 0 : -e.delta.y;
          scrollBy(d.view, d.book, dx, dy, this.sheetSize); cx.notify();
        },
      }));
  }

  // Pick up edits made on disk to the shown file.
  reload(cx) {
    const g = this.group(), tab = g.tabs.find(t => keyOf(t) === g.active);
    if (tab && !this.docs.get(g.active)?.loading) this.load(tab, cx);
  }

  diagram(source, cx) {
    const theme_ = settings().dark === false ? "default" : "dark", id = hash(`${theme_}\n${source}`);
    let d = diagrams.get(id);
    if (!d) {
      d = { state: "pending", path: `${MERMAID_DIR}/${id}.png` };
      diagrams.set(id, d);
      cx.spawn(async cx => {
        try {
          const r = await exec("sh", ["-c", MMDC, "mermaid", source, `${appHome()}/${d.path}`, theme_]);
          const [w, h] = r.stdout.trim().split(/\s+/).map(Number);
          if (r.code !== 0 || !w || !h) throw new Error(mermaidError(r.stderr) || "mmdc failed (is @mermaid-js/mermaid-cli installed?)");
          Object.assign(d, { state: "ready", w: w / MERMAID_SCALE, h: h / MERMAID_SCALE });
        } catch (e) { Object.assign(d, { state: "error", error: String(e.message ?? e) }); }
        finally { cx.notify(); }
      });
    }
    return d;
  }

  // An image a Markdown page shows, copied into the app folder once per session.
  picture(tab, src, cx) {
    const path = imagePath(tab.path, src), key = `${tab.on ?? ""}:${path}`;
    let p = images.get(key);
    if (!p) {
      p = { state: "pending" };
      images.set(key, p);
      cx.spawn(async cx => {
        try {
          const r = await exec("sh", ["-c", IMG, "image", tab.on ?? "", path, `${appHome()}/${IMG_DIR}`,
            `${appHome()}/mods/${MOD}/image_size.py`], { timeout: 150000 });
          const [name, w, h] = r.stdout.trim().split(/\s+/);
          if (r.code !== 0 || !Number(w) || !Number(h)) throw new Error(r.stderr.trim() || `exit ${r.code}`);
          Object.assign(p, { state: "ready", path: `${IMG_DIR}/${name}`, w: Number(w), h: Number(h) });
        } catch (e) { Object.assign(p, { state: "error", error: String(e.message ?? e) }); }
        finally { cx.notify(); }
      });
    }
    return p;
  }

  // The preview's parts, Markdown cut into blocks; kept until the text or theme changes.
  mdParts(text, dark) {
    if (this.mdCache?.text !== text || this.mdCache.dark !== dark)
      this.mdCache = { text, dark, items: parts(body(text), dark).flatMap(p => p.md === undefined ? [p]
        : blocks(p.md).map((b, i, all) => ({ md: b.md, gap: i ? blockGap(all[i - 1].md, b.md) : 0 }))) };
    return this.mdCache.items;
  }

  // The header's find over the preview: every hit highlighted, the current one stronger and
  // scrolled into view; the count goes back to the bar through shared(HITS).
  previewFind(k, items) {
    const f = this.pane ? shared(FIND)?.[this.pane] : null, query = f?.query?.trim() ?? "";
    const found = []; // [item index, start, end]
    if (query) items.forEach((it, i) => {
      if (it.md === undefined) return;
      it.view ??= shown(it.md);
      for (const [a, b] of hits(it.md, query, it.view)) found.push([i, a, b]);
    });
    const at = found.length ? ((f?.at ?? 0) % found.length + found.length) % found.length : -1;
    if (this.pane) {
      const all = shared(HITS) ?? {}, mine = all[this.pane];
      const next = f ? { file: k, query, count: found.length } : null;
      if (JSON.stringify(mine ?? null) !== JSON.stringify(next)) {
        const copy = { ...all };
        if (next) copy[this.pane] = next; else delete copy[this.pane];
        setShared(HITS, Object.keys(copy).length ? copy : null);
      }
    }
    const spot = at >= 0 ? `${k}\n${query}\n${at}` : null;
    if (spot && spot !== this.findSpot) {
      this.mdScroll.scroll_to_item(found[at][0]);
      this.jumped = true; // the find hit wins over a pending restore (previewSpot)
    }
    this.findSpot = spot;
    return { found, at };
  }

  markdownView(k, tab, text, t, cx) {
    const room = Math.max(120, (this.width ?? 600) - 48);
    // Only the focused pane's preview takes the mouse: a drag that ends over another pane never
    // sees its mouse-up, and an unfocused preview would keep selecting on hover.
    const id = `md-${k}-${this.gen}`, items = this.mdParts(text, settings().dark !== false);
    const { found, at } = this.previewFind(k, items);
    const mark = (t.ansi3 ?? "#e5c07b").slice(0, 7);
    return items.map((part, i) => {
      if (part.md !== undefined) {
        let view = TextView.markdown(`${id}-${i}`, part.md).selectable(this.here);
        found.forEach(([j, a, b], n) => { if (j === i && n !== at) view = view.highlight_range(a, b, mark + "55"); });
        if (at >= 0 && found[at][0] === i) view = view.highlight_range(found[at][1], found[at][2], mark + "c0");
        return part.gap ? div().pt(part.gap).child(view) : view;
      }
      if (part.image !== undefined) {
        const p = this.picture(tab, part.image, cx);
        if (p.state === "ready") {
          const s = Math.min(1, room / p.w);
          return div().w_full().py(8).child(image(p.path).w(p.w * s).h(p.h * s));
        }
        return div().py(8).text_size(12).text_color(p.state === "error" ? t.ansi1 : t.dim)
          .child(p.state === "error" ? `Cannot show image ${part.image}: ${p.error}` : `Loading image ${part.image}…`);
      }
      const d = this.diagram(part.mermaid, cx);
      if (d.state === "ready") {
        const s = Math.min(1, room / d.w);
        return h_flex().w_full().justify_center().py(8).child(image(d.path).w(d.w * s).h(d.h * s));
      }
      if (d.state === "pending") return div().py(8).text_size(12).text_color(t.dim).child("Rendering diagram…");
      return v_flex().py(8).gap(4)
        .child(div().text_size(12).text_color(t.ansi1).child(`Mermaid error: ${d.error}`))
        .child(TextView.markdown(`${id}-${i}-src`, "```mermaid\n" + part.mermaid + "```").selectable(this.here));
    });
  }

  // Keeps each preview's place across remounts (see RESTORE_MS). Tracks the offset while the
  // preview is settled; after a remount, puts it back once the page is tall enough again.
  // Returns the invisible child to reveal, or null. Every preview of the group shares mdScroll.
  previewSpot(k, count, cx) {
    const h = this.mdScroll, y = h.offset().y, key = `${k}\n${this.gen}`, now = Date.now();
    if (this.mdKey !== key) {
      // Last frame's layout is still the old preview's: file its offset before it's lost.
      const prev = this.mdKey?.split("\n")[0], old = prev != null && this.spots.get(prev);
      if (old && !(old.until > now)) old.y = y;
      const s = this.spots.get(k) ?? { y: 0 };
      s.until = now + RESTORE_MS;
      this.spots.set(k, s);
      this.mdKey = key;
    }
    const s = this.spots.get(k);
    if (this.jumped) { this.jumped = false; s.until = 0; }
    if (!(s.until > now)) { s.y = y; return null; }
    if (!this.restoreTick) {
      this.restoreTick = true;
      cx.timer.after(50, cx => { this.restoreTick = false; cx.notify(); });
    }
    const vh = h.viewport_size().height;
    if (Math.abs(y - s.y) <= 1 || !vh || h.content_size().height < s.y + vh - 1) return null;
    h.scroll_to_item(count);
    return div().absolute().top(s.y).left(0).w(1).h(vh);
  }

  // One render at a time per group: dragging a split asks for many widths, and only the last
  // matters. Until the wanted render lands, the tab's last rendered page stands in, scaled.
  htmlPage(tab, text, cx) {
    const k = keyOf(tab), width = Math.max(200, Math.round((this.width ?? 0) / HTML_STEP) * HTML_STEP);
    const look = settings().dark === false ? "light" : "dark";
    const id = hash(`${look}\n${width}\n${tab.on ?? ""}:${tab.path}\n${text}`);
    this.shown ??= new Map();
    let p = pages.get(id);
    if (!p && this.width && !this.rendering) {
      p = { state: "pending", path: `${HTML_DIR}/${id}.png` };
      pages.set(id, p); this.rendering = true;
      cx.spawn(async cx => {
        try {
          // A file on another machine is copied here first; a local one keeps its relative links.
          const src = await this.localFile(tab, text);
          const r = await exec("sh", ["-c", SHOT, "html", `${appHome()}/mods/${MOD}/html_shot.cjs`,
            src, `${appHome()}/${p.path}`, String(width), look]);
          const [w, h, cut] = r.stdout.trim().split(/\s+/);
          if (r.code !== 0 || !Number(w) || !Number(h)) throw new Error(r.stderr.trim() || "headless Chrome failed");
          Object.assign(p, { state: "ready", w: Number(w), h: Number(h), cut: cut === "cut" });
        } catch (e) { Object.assign(p, { state: "error", error: String(e.message ?? e) }); }
        finally { this.rendering = false; cx.notify(); }
      });
    }
    if (p?.state === "ready") this.shown.set(k, p);
    return p?.state === "error" ? p : this.shown.get(k) ?? p ?? { state: "pending" };
  }

  // A local path Chrome or a browser can open. A file on another machine is copied here first,
  // so its relative links (CSS, images) don't load; a local one keeps them, and so do its unsaved
  // edits, copied here with a <base> pointing back at the file's folder.
  async localFile(tab, text) {
    const dir = `${appHome()}/${HTML_DIR}`, made = await exec("mkdir", ["-p", dir]);
    if (made.code !== 0) throw new Error(made.stderr.trim() || `cannot create ${dir}`);
    const draft = this.docs.get(keyOf(tab))?.draft;
    if (!tab.on && (draft == null || text !== draft)) return tab.path;
    if (!tab.on) text = withBase(text, tab.path.replace(/[^/]*$/, ""));
    const copy = `${dir}/${hash(`${tab.on ?? ""}:${tab.path}\n${text}`)}.html`;
    // A write onto an existing file is refused; that's fine only if it already holds this text.
    await writeTextFile(copy, text, null).catch(async e => {
      if (await readTextFile(copy).catch(() => null) !== text) throw e;
    });
    return copy;
  }

  // For what the preview can't do: hover, clicks, <details>.
  openInBrowser(tab, cx) {
    const text = this.docs.get(keyOf(tab))?.text;
    if (tab.on && text == null) return; // not read yet: nothing to copy
    cx.spawn(async () => {
      const fail = body => notify({ title: "Cannot open in browser", body, level: "error" });
      try {
        const r = await exec("sh", ["-c", BROWSER, "browser", await this.localFile(tab, text)]);
        if (r.code !== 0) fail(r.stderr.trim() || `exit ${r.code}`);
      } catch (e) { fail(String(e.message ?? e)); }
    });
  }

  htmlView(tab, text, t, cx) {
    const p = this.htmlPage(tab, text, cx);
    if (p.state === "pending") return div().p(12).text_size(12).text_color(t.dim).child("Rendering page…");
    if (p.state === "error") return div().p(12).text_size(12).text_color(t.ansi1).child(`Cannot render this page: ${p.error}`);
    const s = Math.min(1, (this.width ?? p.w) / p.w);
    return v_flex()
      .child(image(p.path).w(p.w * s).h(p.h * s))
      .when(p.cut, el => el.child(div().p(12).text_size(12).text_color(t.dim).child("Page cut short: open it in a browser for the rest")));
  }

  iconButton(t, id, icon, title, onClick) {
    return div().id(id).p(4).rounded(4).flex_none().cursor_pointer().text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(svg(`mods/${MOD}/${icon}.svg`).size(14));
  }

  // The header's find matches for this pane: line number, then the line cut around the hit.
  findList(t) {
    const f = shared(FIND)?.[this.pane];
    if (!this.pane || !f?.matches?.length) return null;
    return v_flex().id("eg-find").flex_none().max_h(220).overflow_y_scrollbar().py(4).border_b(1).border_color(t.border)
      .bg(t.chrome).font_family(settings().font_family).text_size(12)
      .children(f.matches.map((m, i) => h_flex().id(`eg-find-${i}`).h(22).flex_none().px(10).gap(10).items_center().cursor_pointer()
        .bg(i === f.at ? t.selected : t.chrome).hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { setShared(FIND, { ...shared(FIND), [this.pane]: { ...f, at: i } }); cx.notify(); })
        .child(div().w(40).flex_none().text_right().text_color(t.dim).child(String(m.n)))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_color(t.muted)
          .child(div().flex_none().child(m.parts[0]))
          .child(div().flex_none().rounded(3).bg(t.accent).text_color(t.accent_foreground).child(m.parts[1]))
          .child(div().flex_1().min_w(0).truncate().child(m.parts[2])))));
  }

  tabStrip(g, t) {
    return h_flex().id("eg-strip").h(34).flex_none().bg(t.chrome).border_b(1).border_color(t.border).items_center()
      .child(h_flex().id("eg-tabs").flex_1().min_w(0).h_full().overflow_x_scroll().children(g.tabs.map((tab, i) => {
        const k = keyOf(tab), on = k === g.active;
        return h_flex().id(`eg-tab-${i}`).h_full().flex_none().pl(10).pr(4).gap(6).items_center().cursor_pointer()
          .border_r(1).border_color(t.border).text_size(12)
          .bg(on ? t.background : t.chrome).text_color(on ? t.foreground : t.muted)
          .when(on, el => el.border_t(1).border_color(t.accent))
          .hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.activate(); this.edit(x => { x.active = k; }); cx.notify(); })
          .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); this.closeTab(k); cx.notify(); })
          // The Files panel's file menu: download, copy path (mods/ide-files fileMenu).
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "ide-files", kind: "popup", width: 230, height: 170, props: { fileMenu: { path: tab.path, on: tab.on ?? null } } }); })
          .child(svg(`mods/${MOD}/${g.preview.includes(k) ? "preview" : "file"}.svg`).size(13).flex_none().text_color(t.dim))
          .child(div().max_w(220).truncate().child(nameOf(tab.path)))
          .when(this.docs.get(k)?.draft != null, el => el.child(div().flex_none().text_color(t.accent).child("●")))
          .child(div().id(`eg-close-${i}`).p(3).rounded(4).flex_none().text_color(on ? t.muted : t.dim)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(k); cx.notify(); })
            .child(svg(`mods/${MOD}/close.svg`).size(12)));
      })))
      .child(h_flex().flex_none().px(6).gap(2).items_center()
        .when(canPreview(g.tabs.find(x => keyOf(x) === g.active)?.path), el => el.child(
          this.iconButton(t, "eg-md", g.preview.includes(g.active) ? "source" : "preview",
            "Toggle preview (⌘⇧V)", () => { this.activate(); this.togglePreview(g.active); })))
        .when(Boolean(this.docs.get(g.active)?.url), el => el.child(
          this.iconButton(t, "eg-gsheet", "browser", "Open in Google Sheets",
            cx => { this.activate(); cx.open_url(this.docs.get(g.active).url); })))
        .when(isHtml(g.tabs.find(x => keyOf(x) === g.active)?.path), el => el.child(
          this.iconButton(t, "eg-browser", "browser", "Open in browser",
            cx => { this.activate(); const tab = g.tabs.find(x => keyOf(x) === g.active); if (tab) this.openInBrowser(tab, cx); })))
        .when(Boolean(g.active), el => el.child(this.iconButton(t, "eg-split", "split", "Split right (⌘\\)",
          () => { this.activate(); const tab = g.tabs.find(x => keyOf(x) === g.active); if (tab) this.split(tab); }))));
  }

  render(cx) {
    // Our pane id isn't a prop; learn it from focus right after we were clicked or created,
    // unless another open group already owns the focused pane.
    if (this.claimPane || this.handle.is_focused()) {
      const f = focused()?.pane, p = f && panes().find(x => x.pane === f);
      const taken = Object.entries(shared(KEY) ?? {}).some(([id, x]) => id !== this.gid && x.open && x.pane === f);
      if (p?.mod === MOD && !taken) {
        this.claimPane = false;
        if (this.pane !== f) { this.pane = f; this.edit(g => { g.pane = f; }); }
      }
    }
    if (!this.pane) this.learnPane();
    const here = this.pane ? focused()?.pane === this.pane : this.handle.is_focused();
    if (this.here && !here) this.gen++;
    this.here = here;
    const t = theme(), g = this.group(), tab = g.tabs.find(x => keyOf(x) === g.active);
    const k = tab ? keyOf(tab) : null, d = k ? this.docs.get(k) : null;
    if (tab && !d) this.load(tab, cx);
    const h = home(), rel = tab ? (tab.on ? `${tab.on}:` : "") + (tab.path.startsWith(h + "/") ? "~" + tab.path.slice(h.length) : tab.path) : "";
    const preview = k && g.preview.includes(k) && d?.text != null;
    const page = d?.draft ?? d?.text; // the preview follows unsaved edits
    this.shareDraft(this.pane && shared(FIND)?.[this.pane] && d?.draft != null ? { file: k, text: d.draft } : null);
    if (!(preview && isMarkdown(tab.path))) this.mdKey = null;

    return v_flex().id("eg").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_mouse_down("left", () => this.activate())
      .on_key_down((e, cx) => {
        // Esc with the page (not the find field) focused still closes this pane's find bar:
        // dropping its shared entry tells ide-pane to close.
        if (e.key === "escape" && this.pane && shared(FIND)?.[this.pane]) {
          const { [this.pane]: _gone, ...rest } = shared(FIND);
          setShared(FIND, Object.keys(rest).length ? rest : null);
          cx.stop_propagation(); cx.notify();
          return;
        }
        if (!d?.book || !d.view) return;
        const took = this.sheetKey(e, d);
        if (took === "copy") { cx.write_to_clipboard(cellContent(d.book, d.view)); notify({ title: "Copied cell", level: "success", timeout: 1500 }); }
        if (took) { cx.stop_propagation(); cx.notify(); }
      })
      .child(this.tabStrip(g, t))
      .when(Boolean(tab), el => el.child(h_flex().h(24).flex_none().px(12).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(rel))))
      .when(!(preview && isMarkdown(tab.path)) && Boolean(this.findList(t)), el => el.child(this.findList(t)))
      .child(!tab
        ? v_flex().flex_1().items_center().justify_center().text_color(t.dim).child("No open files · pick one in Files")
        : d?.book ? this.sheet(d, t, cx)
        : isSheet(tab.path) ? v_flex().flex_1().p(12).gap(10).text_size(12.5).text_color(d?.error ? t.ansi1 : t.dim)
            .child(div().child(d?.error || "Reading workbook…"))
            .when(Boolean(d?.url), el => el.child(div().id("eg-gsheet-open").flex_none().px(10).py(5).rounded(6).cursor_pointer()
              .bg(t.solid).text_color(t.solid_foreground).hover(s => s.opacity(0.9))
              .on_click((_e, cx) => cx.open_url(d.url)).child("Open in Google Sheets")))
        : preview && isHtml(tab.path)
          ? v_flex().id(`eg-html-${k}`).flex_1().min_h(0).overflow_y_scrollbar()
              .on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; cx.notify(); } })
              .child(this.htmlView(tab, page, t, cx))
        : preview
          ? (() => {
              const items = this.markdownView(k, tab, page, t, cx), marker = this.previewSpot(k, items.length, cx);
              return v_flex().id(`eg-md-${k}`).flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.mdScroll).px(24).py(16).text_size(14).font_family(PREVIEW_FONT)
                .on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; cx.notify(); } })
                // Scrolling by hand ends a pending restore.
                .on_scroll_wheel(() => { const s = this.spots.get(k); if (s) s.until = 0; })
                .children(items)
                .when(Boolean(marker), el => el.child(marker));
            })()
          : d?.code ? Editor.new(d.code).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(d?.error || "Loading file…"));
  }
}
