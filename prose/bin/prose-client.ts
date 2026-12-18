/// <reference lib="dom" />

// Browser half of prose: bundled at server startup by
// `deno bundle --platform browser` (see prose.ts) and served as
// /bundle.js. Renders the file the server pushes over /doc, a markdown file
// as a GFM preview and an HTML file in a sandboxed frame, hosts real helix in a collapsible xterm.js pane wired to /pty, and
// runs the selection comment popover.

import { languages } from "@codemirror/language-data"
import { LanguageDescription } from "@codemirror/language"
import { classHighlighter, highlightCode } from "@lezer/highlight"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { WebglAddon } from "@xterm/addon-webgl"
import MarkdownExit from "markdown-exit"
import { Conversation } from "./lib/prose/conversation.ts"
import { findConflictEnd, parseConflict } from "./lib/prose/conflict.ts"
import { Theme } from "./lib/prose/theme.ts"
import { setHighlight, type View } from "./lib/prose/view.ts"
import { Changes } from "./lib/prose/changes.ts"
// @ts-expect-error no type declarations
import taskLists from "markdown-it-task-lists"
import mermaid from "mermaid"

// A markdown doc renders into #content. An HTML doc renders in #frame
// instead, and the page has no #content, so the markdown-only code below
// runs only when frame is null.
const frame = document.getElementById("frame") as HTMLIFrameElement | null
const content = document.getElementById("content")!
const popover = document.getElementById("popover")!
const commentText = document.getElementById("comment-text") as HTMLTextAreaElement
const toast = document.getElementById("toast")!
// Absent in ?preview mode (helix runs in a sibling terminal pane instead)
const editorHost = document.getElementById("editor-host")
const editorToggle = document.getElementById("editor-toggle")
const conversation = new Conversation(() => hidePopover(), undefined, view)

// The rendered doc that selections, anchors and flashes work in. An HTML doc
// has none until its frame has loaded.
function view(): View | null {
  if (!frame) return { root: content, win: window }
  const body = frame.contentDocument?.body
  return body ? { root: body, win: frame.contentWindow as Window & typeof globalThis } : null
}

// ---------- document ----------

// The doc this page shows: ?file=<path>, or the server's own file when the
// URL names none. Every request to the server carries it.
const docFile = new URLSearchParams(location.search).get("file") ?? ""
const withFile = (params: Record<string, string> = {}) =>
  new URLSearchParams(docFile ? { file: docFile, ...params } : params)

// The file on disk is the document. The server sends its full text on
// connect and after every change; the diff against the previous text drives
// the change flashes.
let docText: string | null = null
// set until the first render scrolls to the #section the page opened at
let hashPending = location.hash.length > 1
// The doc's absolute path on disk, which an HTML doc's frame loads from
let docPath = ""

function connectDoc() {
  const ws = new WebSocket(`ws://${location.host}/doc?${withFile()}`)
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data)
    if (msg.type === "doc") {
      docPath = msg.file
      applyDoc(msg.text, !msg.live)
    }
    if (msg.type === "versions") changes.setVersions(msg.versions)
    if (msg.type === "cursor") scrollToLine(msg.line - 1)
    if (msg.type === "conversation") conversation.receive(msg, msg.replay)
  }
  ws.onclose = () => {
    conversation.setConnected(false)
    setTimeout(connectDoc, 1000)
  }
}
connectDoc()

// Single contiguous splice turning oldStr into newStr (common prefix/suffix)
function splice(oldStr: string, newStr: string) {
  let start = 0
  const maxStart = Math.min(oldStr.length, newStr.length)
  while (start < maxStart && oldStr[start] === newStr[start]) start++
  let endOld = oldStr.length
  let endNew = newStr.length
  while (endOld > start && endNew > start && oldStr[endOld - 1] === newStr[endNew - 1]) {
    endOld--
    endNew--
  }
  return { start, delLen: endOld - start, insert: newStr.slice(start, endNew) }
}

function applyDoc(text: string, flash = true) {
  if (flash && docText !== null && text !== docText) {
    const { start, insert } = splice(docText, text)
    const lineOf = (offset: number) => text.slice(0, offset).split("\n").length - 1
    // pure deletions still flash the block they happened in
    pendingFlash.push({
      start: lineOf(start),
      end: lineOf(start + insert.length) + 1,
      inserted: insert,
    })
  }
  docText = text
  renderPreview()
}

// The block holding a source line, counted from 0: the narrowest block whose
// data-line range covers it, else the last block that starts before it,
// such as for a blank line between blocks
function scrollToLine(line: number) {
  if (frame) return // HTML has no source line map
  let best: HTMLElement | null = null
  let bestSpan = Infinity
  let before: HTMLElement | null = null
  for (const el of content.querySelectorAll<HTMLElement>("[data-line]")) {
    const [start, end] = el.dataset.line!.split(":").map(Number)
    if (start <= line && line < end && end - start < bestSpan) {
      best = el
      bestSpan = end - start
    }
    if (start <= line) before = el
  }
  ;(best ?? before)?.scrollIntoView({ block: "center" })
}

// ---------- preview ----------

// Mermaid draws its diagrams in fixed colors, so a theme change draws them
// again from the markdown
const theme = new Theme()
document.body.append(theme.button("theme-toggle"))
function initMermaid() {
  mermaid.initialize({
    startOnLoad: false,
    theme: theme.dark ? "dark" : "default",
    // Suppress the "security level" banner that otherwise appears.
    securityLevel: "loose",
  })
}
initMermaid()
theme.onChange(() => {
  // an HTML doc keeps its own colors; its raw diff follows the theme
  if (frame) {
    if (changes.showingRaw) renderPreview()
    return
  }
  initMermaid()
  renderPreview()
})

const md = MarkdownExit({ html: true, linkify: true }).use(taskLists)
// Mermaid fenced blocks: replace token with a custom type so the renderer
// emits <pre class="mermaid"> rather than a syntax-highlighted code block.
// hydrateMermaid() picks those up after each render.
md.core.ruler.push("mermaid_fence", (state) => {
  for (const token of state.tokens) {
    if (token.type === "fence" && token.info.trim() === "mermaid") {
      token.type = "mermaid_diagram"
      token.tag = ""
    }
  }
  return true
})
md.renderer.rules.mermaid_diagram = (tokens, idx) => {
  const src = md.utils.escapeHtml(tokens[idx].content)
  return `<pre class="mermaid">${src}</pre>\n`
}

// Stamp block elements with their source line range so remote-edit flashes
// can find the right blocks after a re-render.
md.core.ruler.push("data_line", (state) => {
  if (state.env.nested) return true // conflict panels: lines are meaningless
  for (const token of state.tokens) {
    if (token.map && token.nesting !== -1) {
      token.attrSet("data-line", `${token.map[0]}:${token.map[1]}`)
    }
  }
  return true
})

// jj/git conflict markers left in the file: render each side (and the base)
// as markdown in a labelled box instead of a wall of marker lines. Top level
// only, matching where jj writes them. `alt` lets a marker line interrupt a
// paragraph, since jj puts no blank line before it.
md.block.ruler.before("table", "conflict", (state, startLine, endLine, silent) => {
  // Column 0 only. Inside a list item this runs as a terminator (silent), so
  // an unindented marker ends the item and the top-level pass renders it.
  if (state.tShift[startLine] > 0) return false
  const raw = (i: number) => state.src.slice(state.bMarks[i], state.eMarks[i])
  if (!raw(startLine).startsWith("<<<<<<<")) return false
  const lines: string[] = []
  for (let i = startLine; i < endLine; i++) lines.push(raw(i))
  const end = findConflictEnd(lines, 0)
  if (end < 0) return false
  if (silent) return true
  const token = state.push("conflict", "div", 0)
  token.block = true
  token.map = [startLine, startLine + end + 1]
  token.meta = parseConflict(lines, 0, end)
  state.line = startLine + end + 1
  return true
}, { alt: ["paragraph", "reference", "blockquote", "list"] })
md.renderer.rules.conflict = (tokens, idx, _opts, _env, self) => {
  const t = tokens[idx]
  const conflict = t.meta as ReturnType<typeof parseConflict>
  const esc = md.utils.escapeHtml
  const panels = conflict.panels.map((p) => {
    const changed = p.changed?.length
      ? ` data-changed="${esc(JSON.stringify(p.changed))}"`
      : ""
    return `<section class="conflict-panel" data-kind="${p.kind}"${changed}>` +
      `<div class="conflict-label">${esc(p.label)}</div>` +
      `<div class="conflict-body">${md.render(p.text, { nested: true })}</div></section>`
  })
  return `<div${self.renderAttrs(t)} class="conflict"><div class="conflict-title">${
    esc(conflict.title)
  }</div>${panels.join("")}</div>\n`
}

// In jj's diff-style markers the changed lines are known exactly; mark them
// in the rendered panels so a one-word difference doesn't hide in a paragraph.
function markConflictChanges() {
  for (
    const panel of content.querySelectorAll<HTMLElement>(".conflict-panel[data-changed]")
  ) {
    const body = panel.querySelector<HTMLElement>(".conflict-body")!
    const cls = panel.dataset.kind === "base" ? "conflict-removed" : "conflict-added"
    const lines = JSON.parse(panel.dataset.changed!) as string[]
    if (wrapText(body, lines.join("\n"), cls)) continue
    for (const line of lines) wrapText(body, line, cls)
  }
}

// GitHub expands two kinds of bare URL on their own line into embeds: a blob
// permalink with a line range becomes a code snippet, and a user-attachments
// asset becomes an image or video. Swap such paragraphs for a placeholder
// that hydrateEmbeds fills in after render.
const permalinkRe =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/([^#?]+)(?:\?[^#]*)?#L(\d+)(?:-L(\d+))?$/
const assetRe =
  /^https:\/\/(?:github\.com\/user-attachments\/assets\/|private-user-images\.githubusercontent\.com\/)\S+$/

md.core.ruler.push("gh_embed", (state) => {
  const toks = state.tokens
  for (let i = 0; i + 2 < toks.length; i++) {
    const [open, inline, close] = [toks[i], toks[i + 1], toks[i + 2]]
    if (open.type !== "paragraph_open" || close.type !== "paragraph_close") continue
    const kids = inline.children ?? []
    if (
      kids.length !== 3 || kids[0].type !== "link_open" || kids[2].type !== "link_close"
    ) {
      continue
    }
    const href = kids[0].attrGet("href") ?? ""
    if (kids[1].content !== href) continue
    if (!permalinkRe.test(href) && !assetRe.test(href)) continue
    const tok = new state.Token("gh_embed", "div", 0)
    tok.attrSet("class", "gh-embed")
    tok.attrSet("data-src", href)
    tok.map = open.map
    tok.block = true
    toks.splice(i, 3, tok)
  }
  return true
})
md.renderer.rules.gh_embed = (tokens, idx, _opts, _env, self) => {
  const t = tokens[idx]
  const href = t.attrGet("data-src") ?? ""
  // Placeholder degrades to the plain link until hydrated
  return `<div${self.renderAttrs(t)}><a href="${md.utils.escapeHtml(href)}">${
    md.utils.escapeHtml(href)
  }</a></div>\n`
}

// Resolved embed contents, keyed by URL. Permalinks are immutable and asset
// redirects stay valid long enough for a session, so nothing expires.
const embedCache = new Map<string, Promise<HTMLElement>>()

function buildEmbed(href: string): Promise<HTMLElement> {
  let p = embedCache.get(href)
  if (!p) {
    p = (permalinkRe.test(href) ? buildBlobEmbed(href) : buildAssetEmbed(href)).catch(
      (e) => {
        embedCache.delete(href) // retry on next render
        const el = document.createElement("div")
        el.className = "gh-embed-error"
        el.textContent = `couldn't load embed: ${e instanceof Error ? e.message : e}`
        return el
      },
    )
    embedCache.set(href, p)
  }
  return p
}

async function buildBlobEmbed(href: string): Promise<HTMLElement> {
  const [, owner, repo, ref, path, startStr, endStr] = permalinkRe.exec(href)!
  const start = Number(startStr)
  const end = endStr ? Number(endStr) : start
  const q = new URLSearchParams({ owner, repo, ref, path })
  const res = await fetch(`/gh/blob?${q}`)
  if (!res.ok) throw new Error(await res.text())
  const lines = (await res.text()).split("\n").slice(start - 1, end)
  const code = lines.join("\n")

  const root = document.createElement("div")
  root.className = "gh-blob"
  const header = document.createElement("div")
  header.className = "gh-blob-header"
  const shortRef = /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref
  header.innerHTML = `<a href="${md.utils.escapeHtml(href)}" target="_blank">${
    md.utils.escapeHtml(repo + "/" + path)
  }</a> <span>${start === end ? `Line ${start}` : `Lines ${start} to ${end}`} in <code>${
    md.utils.escapeHtml(shortRef)
  }</code></span>`
  const body = document.createElement("div")
  body.className = "gh-blob-body"
  const gutter = document.createElement("pre")
  gutter.className = "gh-blob-gutter"
  gutter.textContent = lines.map((_, i) => start + i).join("\n")
  const pre = document.createElement("pre")
  const codeEl = document.createElement("code")
  codeEl.textContent = code
  pre.append(codeEl)
  body.append(gutter, pre)
  root.append(header, body)
  const desc = LanguageDescription.matchFilename(languages, path)
  if (desc) await highlightElement(codeEl, desc, { detached: true })
  return root
}

async function buildAssetEmbed(href: string): Promise<HTMLElement> {
  const res = await fetch(`/gh/asset?${new URLSearchParams({ url: href })}`)
  if (!res.ok) throw new Error(await res.text())
  const { src, type } = (await res.json()) as { src: string; type: string }
  const video = () => {
    const v = document.createElement("video")
    v.src = src
    v.controls = true
    v.muted = true
    return v
  }
  if (type.startsWith("video/")) return video()
  const img = document.createElement("img")
  img.src = src
  img.alt = href
  // The type is inferred from the URL and may be missing; a failed image
  // load most likely means it was a video.
  if (!type) img.onerror = () => img.replaceWith(video())
  return img
}

// Render any <pre class="mermaid"> blocks mermaid left in the DOM after a
// render pass. mermaid.run() replaces each pre with an SVG in place.
async function hydrateMermaid() {
  const nodes = content.querySelectorAll<HTMLElement>("pre.mermaid:not(.mermaid-rendered)")
  if (nodes.length === 0) return
  for (const el of nodes) el.classList.add("mermaid-rendered")
  try {
    await mermaid.run({ nodes })
  } catch (e) {
    // mermaid throws on syntax errors in the diagram source; surface the
    // message so the user knows what to fix without crashing the page.
    console.error("mermaid render error:", e)
  }
}

async function hydrateEmbeds() {
  for (const el of content.querySelectorAll<HTMLElement>(".gh-embed[data-src]")) {
    const built = await buildEmbed(el.dataset.src!)
    if (!el.isConnected) continue // a re-render replaced this block mid-load
    el.replaceChildren(built.cloneNode(true))
    el.classList.add("hydrated")
  }
}

// Images and videos the draft references by local path (screenshots not yet
// uploaded to GitHub) are served by the prose server, relative to the draft.
function rewriteLocalMedia() {
  for (const el of content.querySelectorAll<HTMLElement>("img, video, source")) {
    const src = el.getAttribute("src")
    if (!src || /^(https?:|data:|blob:|\/local\?)/.test(src)) continue
    el.setAttribute("src", `/local?${withFile({ path: src })}`)
  }
}

// GitHub's heading anchors, so a #section link written for GitHub lands
// here: the heading's text lowercased, punctuation dropped, each space a
// hyphen, and repeats numbered -1, -2. A heading's own id wins. Removed
// words in the changes view don't count, and headings in removed blocks get
// no id, so an old heading never takes a current one's anchor.
function addHeadingIds() {
  const seen = new Map<string, number>()
  for (const h of content.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    if (h.closest(".diff-removed")) continue
    const text = h.cloneNode(true) as HTMLElement
    for (const del of text.querySelectorAll(".diff-del")) del.remove()
    const slug = (text.textContent ?? "").trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-")
    const n = seen.get(slug) ?? 0
    seen.set(slug, n + 1)
    if (!h.id) h.id = n ? `${slug}-${n}` : slug
  }
}

// Links to other local files go through /follow, which opens a linked
// markdown file in this page's server and serves linked media raw. Web
// links, mail links and in-page #anchors are left alone.
function rewriteLocalLinks() {
  for (const a of content.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = a.getAttribute("href")!
    if (/^([a-z][a-z0-9+.-]*:|#|\/(follow|local)\?)/i.test(href)) continue
    a.setAttribute("href", `/follow?${new URLSearchParams({ from: docFile, path: href })}`)
  }
}

// 0-based [start, end) source line ranges to flash on the next render, with
// the inserted source text so small edits can flash just the changed words
let pendingFlash: { start: number; end: number; inserted: string }[] = []

// Highlight fenced code blocks in the preview with the same lezer parsers
// the editor pane uses (already in the bundle via @codemirror/language-data);
// classHighlighter emits tok-* classes styled in the page CSS.
async function highlightCodeBlocks() {
  for (
    const el of content.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')
  ) {
    const lang = /language-(\S+)/.exec(el.className)?.[1]
    if (!lang) continue
    const desc = LanguageDescription.matchLanguageName(languages, lang, true)
    if (desc) await highlightElement(el, desc)
  }
}

async function highlightElement(
  el: HTMLElement,
  desc: LanguageDescription,
  { detached = false } = {},
) {
  const support = await desc.load()
  if (!detached && !el.isConnected) return // a re-render replaced this block mid-load
  const code = el.textContent ?? ""
  const frag = document.createDocumentFragment()
  highlightCode(
    code,
    support.language.parser.parse(code),
    classHighlighter,
    (text, classes) => {
      if (classes) {
        const span = document.createElement("span")
        span.className = classes
        span.textContent = text
        frag.append(span)
      } else {
        frag.append(text)
      }
    },
    () => frag.append("\n"),
  )
  el.replaceChildren(frag)
}

// Find a piece of source text within a rendered block and wrap it in an
// inline span of the given class. Whitespace is stripped from both sides
// before matching (hard-wrapped source vs reflowed rendered text); a second
// attempt strips inline markdown markers. Returns false when the text can't
// be located or covers most of the block — callers fall back to marking the
// whole block.
function wrapText(el: HTMLElement, inserted: string, className: string): boolean {
  const doc = el.ownerDocument
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const positions: { node: Text; offset: number }[] = []
  let haystack = ""
  for (
    let node = walker.nextNode() as Text | null;
    node;
    node = walker.nextNode() as Text | null
  ) {
    for (let i = 0; i < node.data.length; i++) {
      if (/\s/.test(node.data[i])) continue
      haystack += node.data[i]
      positions.push({ node, offset: i })
    }
  }
  const candidates = [inserted, inserted.replace(/[*_`~[\]]/g, "")]
    .map((s) => s.replace(/\s+/g, ""))
  for (const needle of candidates) {
    // too short to locate reliably, or a rewrite of most of the block
    if (needle.length < 3 || needle.length >= 0.6 * haystack.length) return false
    const idx = haystack.indexOf(needle)
    if (idx < 0) continue
    const start = positions[idx]
    const end = positions[idx + needle.length - 1]
    const range = doc.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset + 1)
    const span = doc.createElement("span")
    span.className = className
    try {
      range.surroundContents(span)
    } catch {
      // range crosses element boundaries; extract-and-reinsert instead
      span.appendChild(range.extractContents())
      range.insertNode(span)
    }
    return true
  }
  return false
}

// A leading YAML frontmatter block (fleet task notes have one) would render
// as a rule plus a setext heading. As a yaml code block it reads as data, and
// swapping only the two fence lines keeps line numbers for the change flashes.
function frontmatterAsCode(text: string) {
  if (!text.startsWith("---\n")) return text
  const end = text.indexOf("\n---\n", 3)
  if (end === -1) return text
  return "```yaml\n" + text.slice(4, end) + "\n```\n" + text.slice(end + 5)
}

// The changes view (lib/prose/changes.ts): its toggle sits left of the
// theme button, and its toolbar and raw diff at the top of the preview pane
const changes = new Changes({
  md,
  rawOnly: !!frame,
  query: withFile,
  themeMode: () => theme.mode,
  rerender: () => renderPreview(),
})
document.body.append(changes.toggle)
document.getElementById("preview-pane")!.prepend(changes.bar, changes.raw)

function renderPreview() {
  // null until the base version's text loads, which renders again
  const base = changes.active ? changes.baseText() : null
  if (changes.showingRaw) {
    if (base !== null) changes.renderRaw(base, docText ?? "", docPath.split("/").pop() || "doc")
    pendingFlash = [] // nothing in the raw diff flashes
    return
  }
  if (frame) return renderFrame(frame)
  content.innerHTML = md.render(frontmatterAsCode(docText ?? ""))
  if (base !== null) {
    changes.decorate(content, frontmatterAsCode(base), frontmatterAsCode(docText ?? ""))
  }
  markConflictChanges()
  addHeadingIds()
  highlightCodeBlocks()
  rewriteLocalMedia()
  rewriteLocalLinks()
  // the doc arrives over the websocket after the page loads, too late for
  // the browser to find a #section the page was opened at
  if (hashPending && docText !== null) {
    hashPending = false
    document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView()
  }
  hydrateMermaid()
  hydrateEmbeds()
  setHighlight(view(), "pending-comment", null) // ranges are stale after re-render
  if (pendingFlash.length > 0) {
    const els = [...content.querySelectorAll<HTMLElement>("[data-line]")]
    const hit = els.filter((el) => {
      const [s, e] = el.dataset.line!.split(":").map(Number)
      return pendingFlash.some((r) => s < r.end && e > r.start)
    })
    // flash only the innermost matching blocks; within one, flash just the
    // inserted text when it's small and locatable, else the whole block
    for (const el of hit) {
      if (hit.some((other) => other !== el && el.contains(other))) continue
      const [s, e] = el.dataset.line!.split(":").map(Number)
      const ranges = pendingFlash.filter((r) => s < r.end && e > r.start)
      let scoped = ranges.length > 0
      for (const r of ranges) {
        scoped = wrapText(el, r.inserted, "flash-inline") && scoped
      }
      if (!scoped) el.classList.add("flash")
    }
    pendingFlash = []
  }
}

// ---------- HTML in a frame ----------

// An HTML doc renders in an iframe of /raw/<its path>, which runs none of its
// scripts: the frame's sandbox omits allow-scripts, and the server's CSP for
// it allows none. Its relative stylesheets, fonts and images load from
// beside it. The frame keeps the page's origin, so the selection popover,
// anchors and flashes reach into its document.
const FRAME_STYLE = `
::highlight(pending-comment), ::highlight(conversation-anchor) { background-color: rgba(84, 174, 255, 0.4); }
@keyframes prose-flash { from { background-color: rgba(255, 223, 93, 0.5); } to { background-color: transparent; } }
.prose-flash { animation: prose-flash 1.8s ease-out; border-radius: 2px; }
`

// The text an HTML edit added, without its markup, for the change flash
function insertedText(html: string) {
  return new DOMParser().parseFromString(html, "text/html").body.textContent ?? ""
}

// Each render loads the frame again, from a new URL so the browser can't
// reuse the last load. The scroll position carries over by hand, and the
// listeners attach again on load. An edit flashes the text it added when
// that text can be found. Without a source line map, a deletion or a
// markup-only change flashes nothing.
let frameLoads = 0
function renderFrame(frame: HTMLIFrameElement) {
  const win = frame.contentWindow
  const scroll = win ? [win.scrollX, win.scrollY] : [0, 0]
  const inserted = pendingFlash.map((r) => insertedText(r.inserted))
  pendingFlash = []
  frame.onload = () => {
    const doc = frame.contentDocument
    if (!doc?.body) return
    const style = doc.createElement("style")
    style.textContent = FRAME_STYLE
    doc.head.append(style)
    frame.contentWindow!.scrollTo(scroll[0], scroll[1])
    wireFrame(doc)
    for (const text of inserted) wrapText(doc.body, text, "prose-flash")
  }
  const path = docPath.split("/").map(encodeURIComponent).join("/")
  frame.src = `/raw${path}?load=${++frameLoads}`
}

function wireFrame(doc: Document) {
  doc.addEventListener("mouseup", onMouseUp)
  doc.addEventListener("contextmenu", restoreSelection)
  // Keys typed in the frame, such as ⌘E for the editor pane, reach the
  // page's own shortcuts
  doc.addEventListener("keydown", (e) => {
    const copy = new KeyboardEvent("keydown", {
      key: e.key,
      code: e.code,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      cancelable: true,
    })
    if (!document.dispatchEvent(copy)) e.preventDefault()
  })
  // Links to local files open through /follow in the whole tab, as in a
  // markdown doc. Web links open in a new tab, and in-page anchors scroll
  // the frame.
  for (const a of doc.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = a.getAttribute("href")!
    if (href.startsWith("#")) continue
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      a.target = "_blank"
      a.rel = "noopener"
    } else {
      a.href = `/follow?${new URLSearchParams({ from: docFile, path: href })}`
      a.target = "_top"
    }
  }
}

// ---------- helix pane ----------

// Real helix runs server-side in a pty (see prose.ts servePty); this pane is
// its terminal. It starts on first show and keeps running while hidden, so
// toggling the pane doesn't lose editor state.
const EDITOR_VISIBILITY_PREF = "prose-editor"
let term: Terminal | null = null
let ptySock: WebSocket | null = null

function startHelix(host: HTMLElement) {
  term = new Terminal({
    fontSize: 13,
    fontFamily: '"Berkeley Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    // the background of helix's tomorrow_night theme (helix/themes in the
    // dotfiles), so the cells helix leaves blank match the ones it draws
    theme: { background: "#1d1f21" },
    cursorBlink: false,
    macOptionIsMeta: true,
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(host)
  // The default DOM renderer can't keep up with helix's full-viewport
  // redraws (holding k scrolled several times slower than in a terminal).
  // WebGL renders the same output at terminal speed; if the context is lost
  // or unavailable, dispose the addon and xterm falls back to the DOM renderer.
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => webgl.dispose())
    term.loadAddon(webgl)
  } catch (err) {
    console.warn("prose: WebGL renderer unavailable, using DOM renderer", err)
  }
  fit.fit()
  // Reachable from the devtools console for debugging rendering issues
  Object.assign(globalThis, { proseTerm: term })
  // Let ⌘-chords through to the page (⌘E toggles this pane, ⌘S is swallowed
  // below) instead of xterm eating them.
  term.attachCustomKeyEventHandler((e) => !e.metaKey)

  const spawnSize = { cols: term.cols, rows: term.rows }
  const ws = new WebSocket(
    `ws://${location.host}/pty?${withFile({
      cols: String(spawnSize.cols),
      rows: String(spawnSize.rows),
    })}`,
  )
  ws.binaryType = "arraybuffer"
  ptySock = ws
  const send = (msg: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
  }
  const sendSize = () => send({ type: "resize", cols: term!.cols, rows: term!.rows })
  ws.onopen = () => {
    // A fit that ran while the socket was still connecting had nowhere to
    // go; if the size moved on since spawn, tell helix now.
    if (term!.cols !== spawnSize.cols || term!.rows !== spawnSize.rows) sendSize()
  }
  ws.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) term?.write(new Uint8Array(e.data))
  }
  ws.onclose = () => {
    ptySock = null
    term?.write("\r\n\x1b[2m[helix exited — click here to restart]\x1b[0m")
    host.addEventListener("click", () => restartHelix(host), { once: true })
  }
  term.onData((data) => send({ type: "input", data }))
  // Spawn counts as a resize: switching to the alternate screen, which helix
  // does at startup, also fires xterm's scroll event.
  let lastResizeAt = Date.now()
  term.onResize(() => {
    lastResizeAt = Date.now()
    sendSize()
  })
  // Helix positions the cursor before every write and never wraps or line
  // feeds, so the alternate screen should never scroll. When it does, helix
  // and xterm disagree about the size (or a glyph width) and every row is
  // off by one until helix happens to rewrite it. Ask helix for a full
  // redraw, which it does on any resize event. Around a resize this is
  // expected and self-correcting: frames drawn for the old size land after
  // xterm shrank, and helix's redraw for the new size repairs them. Outside
  // that window it is an anomaly, so leave a trace in the console. Capped so
  // a persistent disagreement can't turn into a redraw loop.
  const redraws: number[] = []
  let redrawTimer: ReturnType<typeof setTimeout> | undefined
  term.onScroll(() => {
    if (!term || term.buffer.active.type !== "alternate") return
    // xterm fires this before the resize event of the same resize() call, so
    // judge a moment later.
    setTimeout(() => {
      const now = Date.now()
      if (!term || now - lastResizeAt < 1000) return
      while (redraws.length && now - redraws[0] > 10_000) redraws.shift()
      if (redraws.length >= 3) return
      console.warn(
        `prose: helix pane scrolled unexpectedly at ${term.cols}x${term.rows}; requesting redraw`,
      )
      clearTimeout(redrawTimer)
      redrawTimer = setTimeout(() => {
        redraws.push(Date.now())
        send({ type: "redraw" })
      }, 300)
    }, 50)
  })
  new ResizeObserver(() => {
    if (document.body.classList.contains("editor-shown")) fit.fit()
  }).observe(host)
  term.focus()
}

function restartHelix(host: HTMLElement) {
  term?.dispose()
  term = null
  startHelix(host)
}

function setEditorShown(shown: boolean) {
  if (!editorHost) return
  document.body.classList.toggle("editor-shown", shown)
  try {
    localStorage.setItem(EDITOR_VISIBILITY_PREF, shown ? "1" : "0")
  } catch {
    // storage unavailable; the toggle still works for this page load
  }
  if (!shown) return
  if (!ptySock) startHelix(editorHost)
  else term?.focus()
}

if (editorHost && editorToggle) {
  let storedPref: string | null = null
  try {
    storedPref = localStorage.getItem(EDITOR_VISIBILITY_PREF)
  } catch {
    // ignore
  }
  setEditorShown(storedPref === "1")

  editorToggle.addEventListener("click", () => {
    setEditorShown(!document.body.classList.contains("editor-shown"))
  })
  document.addEventListener("keydown", (e) => {
    if (e.key === "e" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      setEditorShown(!document.body.classList.contains("editor-shown"))
    }
  })

  // Helix auto-saves, so ⌘S has nothing to do; consume the reflexive macOS
  // save shortcut before the browser opens its Save Page UI.
  document.addEventListener(
    "keydown",
    (event) => {
      if (
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "s" &&
        event.target instanceof Node &&
        editorHost.contains(event.target)
      ) {
        event.preventDefault()
        event.stopPropagation()
      }
    },
    { capture: true },
  )
}

// ---------- comment popover ----------

function showToast(msg: string) {
  toast.textContent = msg
  toast.style.opacity = "1"
  setTimeout(() => (toast.style.opacity = "0"), 1500)
}

type Captured = {
  selection: string
  prefix: string
  suffix: string
  embed?: string
  base?: string
  removed?: string
  rect: DOMRect
  range: Range
}

// Selection + up to 60 chars of context on each side, for anchoring the
// comment to the markdown source on the Claude side.
function captureSelection(): Captured | null {
  const v = view()
  if (!v) return null
  const root = v.root
  const sel = v.win.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return null
  const before = range.cloneRange()
  before.setStart(root, 0)
  before.setEnd(range.startContainer, range.startOffset)
  const after = range.cloneRange()
  after.setEnd(root, root.childNodes.length)
  after.setStart(range.endContainer, range.endOffset)
  // Embedded content has no counterpart in the markdown source; a selection
  // inside one also carries the URL that produced it.
  const anchorEl = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement
  const embed = frame ? undefined : anchorEl?.closest<HTMLElement>(".gh-embed")?.dataset.src
  // In the changes view the preview also shows text the file no longer has:
  // removed blocks and removed words. Selection and context leave it out, so
  // they match the file. A selection wholly inside removed text keeps it, and
  // carries the old text in removed.
  const diffed = changes.active && !frame
  const inRemoved = diffed ? anchorEl?.closest<HTMLElement>(".diff-removed, .diff-del") : null
  let selection = diffed && !inRemoved ? currentText(range) : range.toString()
  // a removed block's old source, or the removed words themselves
  let removed = inRemoved ? inRemoved.dataset.oldSrc ?? inRemoved.textContent ?? "" : undefined
  if (diffed && !inRemoved && !selection.trim()) {
    selection = range.toString()
    removed = selection
  }
  // A range in the frame measures from the frame's viewport
  const rect = range.getBoundingClientRect()
  const offset = frame?.getBoundingClientRect()
  return {
    selection,
    embed,
    ...(diffed ? { base: changes.baseId ?? undefined } : {}),
    ...(removed ? { removed: removed.slice(0, 2000) } : {}),
    prefix: (diffed ? currentText(before) : before.toString()).slice(-60),
    suffix: (diffed ? currentText(after) : after.toString()).slice(0, 60),
    rect: offset
      ? new DOMRect(rect.x + offset.x, rect.y + offset.y, rect.width, rect.height)
      : rect,
    range: range.cloneRange(),
  }
}

// A range's text without the changes view's removed text and fold buttons
function currentText(range: Range) {
  const fragment = range.cloneContents()
  for (const el of fragment.querySelectorAll(".diff-del, .diff-removed, .diff-fold")) el.remove()
  return fragment.textContent ?? ""
}

let captured: Captured | null = null
let selectionSending = false

function hidePopover() {
  popover.style.display = "none"
  commentText.value = ""
  captured = null
  setHighlight(view(), "pending-comment", null)
  conversation.suspendToasts(false)
}

// Focusing the comment box clears the browser's native Selection, though the
// CSS Highlight remains visible. Restore the captured range so the native
// context menu recognizes selected text and offers actions such as Copy.
// The frame's document is a separate realm, so its nodes fail instanceof
// Node checks against this page's Node; a target only needs to be a node.
function restoreSelection(e: MouseEvent) {
  const v = view()
  const target = e.target as Node | null
  if (!captured || !v || !target?.nodeType || !v.root.contains(target)) return
  // a reload since the capture left its range in the old document
  if (captured.range.startContainer.ownerDocument !== v.root.ownerDocument) return
  const selection = v.win.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(captured.range.cloneRange())
}
if (!frame) content.addEventListener("contextmenu", restoreSelection)

function onMouseUp(e: MouseEvent) {
  // A right-click's mouseup fires after the context menu opens. Moving focus
  // to the comment box then clears the selection before Copy can use it.
  if (e.button !== 0) return
  const target = e.target as Node
  if (popover.contains(target)) return
  if (conversation.element.contains(target)) return
  if (selectionSending) return
  // With an HTML doc, a click on the page around the frame only closes the
  // popover. The frame's selection outlives the click, so capturing it here
  // would open the popover again.
  const outside = frame && (target.ownerDocument ?? target) === document
  const cap = outside ? null : captureSelection()
  if (!cap) {
    hidePopover()
    return
  }
  captured = cap
  // Keep the selection visible while the textarea has focus.
  setHighlight(view(), "pending-comment", cap.range)
  popover.style.display = "flex"
  conversation.suspendToasts(true)
  // Shift left when the selection is too close to the viewport's right edge.
  const maxLeft = document.documentElement.clientWidth - popover.offsetWidth - 8
  const left = Math.max(8, Math.min(cap.rect.left, maxLeft))
  popover.style.left = window.scrollX + left + "px"
  popover.style.top = window.scrollY + cap.rect.bottom + 8 + "px"
  commentText.focus()
}
document.addEventListener("mouseup", onMouseUp)

async function submit(kind: "comment" | "dellm") {
  if (!captured || selectionSending) return
  const text = commentText.value.trim() || undefined
  if (kind === "comment" && !text) return
  const { selection, prefix, suffix, embed, base, removed } = captured
  selectionSending = true
  try {
    const result = await conversation.send({ kind, text, selection, prefix, suffix, embed, base, removed })
    hidePopover()
    window.getSelection()?.removeAllRanges()
    showToast(result.agentConnected ? "Comment sent" : "Comment saved · no agent connected")
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not send comment. Try again.")
  } finally {
    selectionSending = false
  }
}
document.getElementById("send")!.addEventListener("click", () => submit("comment"))
document.getElementById("dellm")!.addEventListener("click", () => submit("dellm"))
commentText.addEventListener("keydown", (e) => {
  // ctrl+enter for terminal-browser panes, where cmd chords may not arrive
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit("comment")
  if (e.key === "Escape") hidePopover()
})
