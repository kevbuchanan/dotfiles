/// <reference lib="dom" />

// The changes view: the doc compared with one of its saved versions (see
// versions.ts). Rendered mode marks the changes in the preview itself, so
// comments work on it as on the plain preview. Added and modified blocks
// stay where they render. Removed blocks render from the old version, in the
// place they had, and a modified block marks its added and removed words.
// Raw mode shows the source's unified diff. An HTML doc has raw mode only.

import { createTwoFilesPatch, diffWordsWithSpace } from "diff"
import { FileDiff, parsePatchFiles } from "@pierre/diffs"
import { type Block, diffBlocks, topBlocks, wordDiffable } from "./blockdiff.ts"
import type { VersionInfo } from "./versions.ts"

type Markdown = Parameters<typeof topBlocks>[0] & { render(src: string): string }

export type ChangesOptions = {
  md: Markdown
  // Only raw mode, for a doc with no block structure to compare
  rawOnly: boolean
  // Query string for a request about this page's doc
  query: (params: Record<string, string>) => URLSearchParams
  themeMode: () => "system" | "light" | "dark"
  // Renders the page again, after a toggle, a new base or a base's text
  // arriving
  rerender: () => void
}

const REASONS: Record<VersionInfo["reason"], string> = {
  open: "opened",
  request: "your request",
  done: "agent done",
}

function versionLabel(v: VersionInfo) {
  const ts = new Date(v.ts)
  const time = ts.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  const day = ts.toDateString() === new Date().toDateString()
    ? ""
    : `${ts.toLocaleDateString([], { month: "short", day: "numeric" })} `
  return `${v.id} · ${day}${time} · ${REASONS[v.reason]}${v.note ? ` "${v.note}"` : ""}`
}

export class Changes {
  active = false
  mode: "rendered" | "raw"
  changesOnly = false
  readonly toggle = document.createElement("button")
  readonly bar = document.createElement("div")
  readonly raw = document.createElement("div")
  #versions: VersionInfo[] = []
  // The base the user picked, else the default, which follows new versions
  #picked: string | null = null
  #texts = new Map<string, string>()
  #loading = new Set<string>()
  #select: HTMLSelectElement
  #summary: HTMLElement
  #modeButtons: HTMLButtonElement[]
  #fileDiff: FileDiff<undefined> | null = null

  constructor(private opts: ChangesOptions) {
    this.mode = opts.rawOnly ? "raw" : "rendered"
    this.toggle.type = "button"
    this.toggle.id = "changes-toggle"
    this.toggle.textContent = "±"
    this.toggle.title = "Show changes since a saved version"
    this.toggle.setAttribute("aria-pressed", "false")
    this.toggle.addEventListener("click", () => this.setActive(!this.active))

    this.bar.id = "changes-bar"
    this.bar.hidden = true
    this.bar.innerHTML = `
      <span class="changes-summary"></span>
      <label>since <select class="changes-base" aria-label="Compare with version"></select></label>
      <span class="changes-modes" role="group" aria-label="Diff view">
        <button type="button" data-mode="rendered">Rendered</button>
        <button type="button" data-mode="raw">Raw</button>
      </span>
      <label class="changes-only"><input type="checkbox"> changes only</label>`
    this.#summary = this.bar.querySelector(".changes-summary")!
    this.#select = this.bar.querySelector("select")!
    this.#select.addEventListener("change", () => {
      this.#picked = this.#select.value
      opts.rerender()
    })
    this.#modeButtons = [...this.bar.querySelectorAll<HTMLButtonElement>("[data-mode]")]
    for (const b of this.#modeButtons) {
      b.disabled = opts.rawOnly && b.dataset.mode === "rendered"
      b.addEventListener("click", () => {
        this.mode = b.dataset.mode as Changes["mode"]
        this.#syncBar()
        opts.rerender()
      })
    }
    const only = this.bar.querySelector<HTMLInputElement>(".changes-only input")!
    only.addEventListener("change", () => {
      this.changesOnly = only.checked
      opts.rerender()
    })
    this.raw.id = "changes-raw"
    this.raw.hidden = true
  }

  setActive(active: boolean) {
    this.active = active
    this.toggle.setAttribute("aria-pressed", String(active))
    this.#syncBar()
    this.opts.rerender()
  }

  setVersions(versions: VersionInfo[]) {
    this.#versions = versions
    this.#select.replaceChildren(
      ...[...versions].reverse().map((v) => new Option(versionLabel(v), v.id)),
    )
    if (this.#picked && !versions.some((v) => v.id === this.#picked)) this.#picked = null
    this.#select.value = this.baseId ?? ""
    if (this.active) this.opts.rerender()
  }

  // The version to compare with: the one picked, else the text as of the
  // user's last request, so the view shows what changed since they asked
  get baseId(): string | null {
    if (this.#picked) return this.#picked
    const requests = this.#versions.filter((v) => v.reason === "request")
    return (requests.at(-1) ?? this.#versions.at(-1))?.id ?? null
  }

  // The base version's text, or null while it loads; the page renders again
  // when it arrives. Versions never change, so each loads once.
  baseText(): string | null {
    const id = this.baseId
    if (!id) return null
    const text = this.#texts.get(id)
    if (text !== undefined) return text
    if (!this.#loading.has(id)) {
      this.#loading.add(id)
      fetch(`/versions?${this.opts.query({ id })}`)
        .then((
          res,
        ) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
        .then((t) => {
          this.#texts.set(id, t)
          this.opts.rerender()
        })
        .catch((error) => console.error(`prose: can't load version ${id}`, error))
        .finally(() => this.#loading.delete(id))
    }
    return null
  }

  get showingRaw() {
    return this.active && this.mode === "raw"
  }

  #syncBar() {
    this.bar.hidden = !this.active
    document.body.classList.toggle("changes-on", this.active)
    document.body.classList.toggle("changes-raw", this.showingRaw)
    this.raw.hidden = !this.showingRaw
    for (const b of this.#modeButtons) {
      b.setAttribute("aria-pressed", String(b.dataset.mode === this.mode))
    }
    this.bar.querySelector<HTMLElement>(".changes-only")!.hidden = this.mode === "raw"
  }

  #setSummary(text: string) {
    this.#summary.textContent = text
  }

  // ---------- raw ----------

  renderRaw(oldText: string, newText: string, name: string) {
    this.#fileDiff?.cleanUp()
    this.#fileDiff = null
    this.raw.replaceChildren()
    if (oldText === newText) {
      this.#setSummary("No changes")
      return
    }
    const patch = createTwoFilesPatch(`a/${name}`, `b/${name}`, oldText, newText, "", "", {
      context: 3,
    })
    const lines = patch.split("\n")
    const plus = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length
    const minus = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length
    this.#setSummary(`+${plus} −${minus} lines`)
    const host = document.createElement("div")
    this.raw.append(host)
    try {
      const meta = parsePatchFiles(`diff --git a/${name} b/${name}\n${patch}`)
        .flatMap((p) => p.files)[0]
      if (!meta) throw new Error("no file in patch")
      const fd = new FileDiff<undefined>({
        diffStyle: "unified",
        themeType: this.opts.themeMode(),
        lineDiffType: "word",
      })
      fd.render({ fileDiff: meta, containerWrapper: host })
      this.#fileDiff = fd
    } catch (error) {
      console.error("prose: can't render the raw diff", error)
      const pre = document.createElement("pre")
      pre.className = "raw-patch"
      pre.textContent = patch
      host.replaceChildren(pre)
    }
  }

  // ---------- rendered ----------

  // Marks the changes from oldText to newText in root, which holds newText
  // rendered with data-line attributes on its top-level blocks
  decorate(root: HTMLElement, oldText: string, newText: string) {
    const { md } = this.opts
    const oldBlocks = topBlocks(md, oldText)
    const newBlocks = topBlocks(md, newText)
    const items = diffBlocks(oldBlocks, newBlocks)
    // A fence puts its data-line on the <code> inside its <pre>
    const byStart = new Map<number, HTMLElement>()
    for (const el of root.children) {
      const line = (el as HTMLElement).dataset?.line ??
        el.querySelector<HTMLElement>(":scope > [data-line]")?.dataset.line
      if (line) byStart.set(Number(line.split(":")[0]), el as HTMLElement)
    }
    const count = { added: 0, removed: 0, modified: 0 }
    // the last element placed, which the next removed block goes after
    let cursor: Element | null = null
    const place = (node: Element) => {
      if (cursor) cursor.after(node)
      else root.prepend(node)
      cursor = node
    }
    for (const item of items) {
      if (item.kind === "removed") {
        count.removed++
        place(this.#removedBlock(oldBlocks[item.old]))
        continue
      }
      if (item.kind === "added") count.added++
      if (item.kind === "modified") count.modified++
      const worded = item.kind === "modified" && wordDiffable(oldBlocks[item.old])
      // a changed block with no word marks shows its old self removed
      if (item.kind === "modified" && !worded) {
        place(this.#removedBlock(oldBlocks[item.old]))
      }
      // a raw HTML block renders without data-line, so it has no element
      const el = byStart.get(newBlocks[item.new].start)
      if (!el) continue
      if (worded) {
        el.classList.add("diff-modified")
        const old = document.createElement("div")
        old.innerHTML = md.render(oldBlocks[item.old].src)
        markWords(old, el)
      } else if (item.kind !== "same") {
        el.classList.add("diff-added")
      }
      cursor = el
    }
    const parts = [
      count.added && `${count.added} added`,
      count.modified && `${count.modified} changed`,
      count.removed && `${count.removed} removed`,
    ].filter(Boolean)
    this.#setSummary(parts.length ? parts.join(", ") : "No changes")
    if (this.changesOnly) fold(root)
  }

  // An old block rendered from its source, without data-line, so change
  // flashes and cursor scrolling never land on it. Its source rides along
  // for comments on removed text.
  #removedBlock(block: Block) {
    const wrap = document.createElement("div")
    wrap.className = "diff-removed"
    wrap.dataset.oldSrc = block.src
    wrap.innerHTML = this.opts.md.render(block.src)
    for (const el of wrap.querySelectorAll("[data-line]")) el.removeAttribute("data-line")
    return wrap
  }
}

// Text nodes under root, each with its offset in root's text
function textNodes(root: Node) {
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: { node: Text; start: number }[] = []
  let start = 0
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    nodes.push({ node: n, start })
    start += n.data.length
  }
  return nodes
}

// Marks the words newEl's text adds to oldEl's with <ins>, and puts the
// words it drops back as <del>, where they were. Each mark sits inside one
// text node, so marks never cut across links or emphasis. Marks go in from
// the end, because splitting a text node leaves its first part in the same
// node: the offsets of the marks still to place stay valid.
export function markWords(oldEl: Element, newEl: Element) {
  const doc = newEl.ownerDocument
  const nodes = textNodes(newEl)
  const newText = nodes.map((n) => n.node.data).join("")
  const ops: ({ type: "ins"; from: number; to: number } | {
    type: "del"
    at: number
    text: string
  })[] = []
  let offset = 0
  for (const part of diffWordsWithSpace(oldEl.textContent ?? "", newText)) {
    const blank = !part.value.trim()
    if (part.added) {
      if (!blank) ops.push({ type: "ins", from: offset, to: offset + part.value.length })
      offset += part.value.length
    } else if (part.removed) {
      if (!blank) ops.push({ type: "del", at: offset, text: part.value })
    } else {
      offset += part.value.length
    }
  }
  // the last first; at one offset the <ins> goes in before the <del>, so
  // the removed words read ahead of the added ones
  ops.sort((a, b) => {
    const pa = a.type === "ins" ? a.from : a.at
    const pb = b.type === "ins" ? b.from : b.at
    return pb - pa || (a.type === "ins" ? -1 : 1)
  })
  for (const op of ops) {
    if (op.type === "del") {
      // at a boundary between nodes, the start of the later one: the earlier
      // may be the whitespace between list items, where a <del> can't render
      const hit = nodes.find((n) =>
        op.at >= n.start && op.at < n.start + n.node.data.length
      ) ??
        nodes.findLast((n) => op.at === n.start + n.node.data.length)
      const del = doc.createElement("del")
      del.className = "diff-del"
      del.textContent = op.text
      if (!hit) {
        newEl.append(del)
        continue
      }
      hit.node.splitText(op.at - hit.start).before(del)
      continue
    }
    for (const n of [...nodes].reverse()) {
      const from = Math.max(op.from, n.start) - n.start
      const to = Math.min(op.to, n.start + n.node.data.length) - n.start
      if (from >= to) continue
      const mid = n.node.splitText(from)
      mid.splitText(to - from)
      const ins = doc.createElement("ins")
      ins.className = "diff-ins"
      mid.replaceWith(ins)
      ins.append(mid)
    }
  }
}

// Changes only: each run of more than two unchanged blocks keeps one block
// of context at each end and folds the rest behind a button
function fold(root: HTMLElement) {
  const changed = (el: Element) =>
    el.matches(".diff-added, .diff-modified, .diff-removed") ||
    el.querySelector(".diff-ins, .diff-del")
  const blocks = [...root.children]
  let run: Element[] = []
  const close = () => {
    const hidden = run.slice(1, -1)
    run = []
    if (hidden.length < 2) return
    const button = document.createElement("button")
    button.type = "button"
    button.className = "diff-fold"
    button.textContent = `${hidden.length} unchanged blocks`
    for (const el of hidden) el.classList.add("diff-folded")
    button.addEventListener("click", () => {
      for (const el of hidden) el.classList.remove("diff-folded")
      button.remove()
    })
    hidden[0].before(button)
  }
  for (const el of blocks) {
    if (changed(el)) close()
    else run.push(el)
  }
  // a trailing run has no change after it, so it keeps context at its start only
  if (run.length) run.push(document.createElement("div"))
  close()
}
