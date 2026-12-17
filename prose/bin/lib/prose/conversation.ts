/// <reference lib="dom" />
import MarkdownExit from "markdown-exit"
import type { Event as ProseEvent, FeedSnapshot, UserInput } from "./events.ts"
import { anchorLabel } from "./patch.ts"
import { setHighlight, type View } from "./view.ts"

// Feed messages need Markdown, but not raw HTML, embeds or remote image loads.
const markdown = new MarkdownExit({ html: false, linkify: true, breaks: true })
markdown.disable("image")

export class Conversation {
  readonly element = document.createElement("section")
  private feed: HTMLElement
  private form: HTMLFormElement
  private input: HTMLTextAreaElement
  private toggle: HTMLButtonElement
  private status: HTMLElement
  private error: HTMLElement
  private empty: HTMLElement
  private newMessages: HTMLButtonElement
  private badge: HTMLElement
  private snapshot: FeedSnapshot | null = null
  private rows = new Map<string, HTMLElement>()
  private read = new Set<string>()
  private toasts = new Map<string, number>()
  private connected = false
  private open = false
  private paused = false
  private selectionActive = false
  private sending = false
  private lastTick = Date.now()

  // onAnchor shows a diff comment's lines, for the diff page. view finds the
  // rendered doc a quoted passage is searched for in, by default #content.
  constructor(
    private onOpen: () => void,
    private onAnchor?: (event: ProseEvent) => void,
    private view: () => View | null = () => ({
      root: document.getElementById("content")!,
      win: window,
    }),
  ) {
    this.element.id = "conversation"
    this.element.setAttribute("aria-label", "Conversation")
    this.element.innerHTML = `
      <div class="conversation-feed" id="conversation-history" role="region" aria-label="Conversation history"></div>
      <p class="conversation-empty" hidden>Ask a question or leave a comment on the document.</p>
      <button class="conversation-new" type="button" hidden>New messages ↓</button>
      <p class="conversation-error" role="alert" hidden></p>
      <div class="conversation-status" role="status"><span class="conversation-status-spinner" aria-hidden="true"></span><span class="conversation-status-text"></span></div>
      <div class="conversation-controls">
        <form class="conversation-compose" hidden>
          <textarea rows="1" aria-label="Message the agent" placeholder="Message the agent…"></textarea>
          <button class="conversation-send" type="submit">Send</button>
        </form>
        <button class="conversation-toggle" type="button" aria-expanded="false" aria-controls="conversation-history" aria-label="Open conversation">
          <span class="conversation-spinner" aria-hidden="true"></span>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>
          <span class="conversation-unread" hidden></span>
        </button>
      </div>`
    document.body.append(this.element)
    this.feed = this.element.querySelector(".conversation-feed")!
    this.form = this.element.querySelector("form")!
    this.input = this.element.querySelector("textarea")!
    this.toggle = this.element.querySelector(".conversation-toggle")!
    this.status = this.element.querySelector(".conversation-status")!
    this.error = this.element.querySelector(".conversation-error")!
    this.empty = this.element.querySelector(".conversation-empty")!
    this.newMessages = this.element.querySelector(".conversation-new")!
    this.badge = this.element.querySelector(".conversation-unread")!
    this.toggle.addEventListener("click", () => this.setOpen(!this.open, true))
    this.form.addEventListener("submit", (event) => {
      event.preventDefault()
      void this.submit()
    })
    this.input.addEventListener("input", () => {
      this.input.style.height = "auto"
      this.input.style.height = Math.min(110, this.input.scrollHeight) + "px"
      this.saveDraft()
    })
    this.element.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.open) {
        event.preventDefault()
        this.setOpen(false)
      }
      if (
        event.target === this.input && event.key === "Enter" &&
        (event.metaKey || event.ctrlKey)
      ) {
        event.preventDefault()
        void this.submit()
      }
    })
    this.feed.addEventListener("scroll", () => {
      if (this.atBottom()) this.newMessages.hidden = true
      this.markRead()
    })
    this.newMessages.addEventListener("click", () => {
      this.feed.scrollTop = this.feed.scrollHeight
      this.newMessages.hidden = true
      this.markRead()
    })
    this.element.addEventListener("pointerenter", () => {
      this.paused = true
    })
    this.element.addEventListener("pointerleave", () => {
      this.paused = false
    })
    // Clicking anywhere else on the page collapses the open conversation
    // without moving focus to the toggle (the click already put it elsewhere).
    document.addEventListener("pointerdown", (event) => {
      if (this.open && !this.element.contains(event.target as Node)) {
        this.setOpen(false, false, false)
      }
    })
    document.addEventListener("visibilitychange", () => this.markRead())
    window.addEventListener("resize", () => this.showRows())
    setInterval(() => {
      const now = Date.now()
      const elapsed = now - this.lastTick
      this.lastTick = now
      if (
        !this.open && !this.paused && !this.selectionActive && !document.hidden &&
        !this.element.contains(document.activeElement)
      ) {
        for (const [id, remaining] of this.toasts) {
          if (remaining <= elapsed) this.toasts.delete(id)
          else this.toasts.set(id, remaining - elapsed)
        }
        this.showRows()
      }
      this.updateStatus()
    }, 500)
    this.updateStatus()
  }

  private key(suffix: string) {
    return `prose-conversation:${this.snapshot?.file}:${suffix}`
  }
  private saveDraft() {
    if (!this.snapshot) return
    try {
      localStorage.setItem(this.key("draft"), this.input.value)
    } catch { /* unavailable */ }
  }
  setConnected(value: boolean) {
    this.connected = value
    this.updateStatus()
  }
  suspendToasts(value: boolean) {
    this.selectionActive = value
    this.element.classList.toggle("selection-active", value)
  }
  reportError(message: string) {
    this.error.textContent = message
    this.error.hidden = !message
  }

  receive(snapshot: FeedSnapshot, replay: boolean) {
    const first = this.snapshot === null
    const bottom = this.atBottom()
    this.snapshot = snapshot
    this.connected = true
    if (first) {
      try {
        const ids = JSON.parse(localStorage.getItem(this.key("read")) ?? "[]")
        if (Array.isArray(ids)) {
          this.read = new Set(ids.filter((id) => typeof id === "string"))
        }
        this.input.value = localStorage.getItem(this.key("draft")) ?? ""
      } catch { /* unavailable */ }
    }
    let added = false
    for (const event of snapshot.events) {
      if (event.kind === "activity" && !event.text) continue
      if (!this.rows.has(event.id)) {
        const row = this.renderMessage(event)
        this.rows.set(event.id, row)
        this.feed.append(row)
        added = true
        if (!replay && event.kind === "activity") this.toasts.set(event.id, 8000)
      }
      if (event.kind !== "activity") {
        const state = snapshot.requests.find((state) => state.id === event.id)
        const label = this.rows.get(event.id)!.querySelector(".conversation-meta")!
        const stateText = state && state.status !== "done"
          ? ` · ${state.status.replace("-", " ")}`
          : ""
        const kind = event.kind === "message"
          ? ""
          : event.kind === "diff-comment"
          ? " · Line comment"
          : " · Selection comment"
        label.textContent = `You${kind}${stateText}`
      }
    }
    this.showRows()
    if (this.open && added) {
      if (bottom || first) this.feed.scrollTop = this.feed.scrollHeight
      else this.newMessages.hidden = false
    }
    this.empty.hidden = this.rows.size > 0 || !this.open
    this.markRead()
    this.updateStatus()
  }

  private renderMessage(event: ProseEvent) {
    const row = document.createElement("article")
    row.className = "conversation-message"
    row.dataset.id = event.id
    row.dataset.from = event.kind === "activity" ? "agent" : "you"
    const meta = document.createElement("div")
    meta.className = "conversation-meta"
    meta.textContent = event.kind === "activity" ? "Agent" : "You"
    row.append(meta)
    if (event.kind === "diff-comment" && event.anchor) {
      const where = document.createElement("button")
      where.type = "button"
      where.className = "conversation-anchor"
      where.textContent = anchorLabel(event.anchor)
      where.title = "Show these lines in the diff"
      where.addEventListener("click", () => {
        this.setOpen(false)
        this.onAnchor?.(event)
      })
      row.append(where)
    } else if (event.kind !== "activity" && event.selection) {
      const quote = document.createElement("button")
      quote.type = "button"
      quote.className = "conversation-anchor"
      quote.textContent = event.selection.length > 180
        ? event.selection.slice(0, 180) + "…"
        : event.selection
      quote.title = "Find this passage in the document"
      quote.addEventListener("click", () => this.findAnchor(event))
      row.append(quote)
    }
    if (event.kind === "activity") {
      const parent = this.snapshot?.events.find((entry) =>
        event.requestIds.includes(entry.id)
      )
      if (parent && "selection" in parent && parent.selection) {
        meta.textContent = `Agent · “${parent.selection.slice(0, 50)}”`
      } else if (parent && "anchor" in parent && parent.anchor) {
        meta.textContent = `Agent · ${anchorLabel(parent.anchor)}`
      }
    }
    const body = document.createElement("div")
    body.className = "conversation-body"
    const text = "text" in event ? event.text : undefined
    body.innerHTML = markdown.render(
      text ||
        (event.kind === "dellm" ? "Rewrite this passage to sound like a person." : ""),
    )
    for (const link of body.querySelectorAll("a")) {
      link.target = "_blank"
      link.rel = "noopener noreferrer"
    }
    row.append(body)
    if (event.kind === "activity") {
      const open = document.createElement("button")
      open.type = "button"
      open.className = "conversation-toast-open"
      open.setAttribute("aria-label", `Read agent message: ${event.text?.slice(0, 100)}`)
      open.addEventListener("click", () => {
        this.setOpen(true)
        this.feed.scrollTop += row.getBoundingClientRect().top -
          this.feed.getBoundingClientRect().top
        this.markRead()
      })
      const dismiss = document.createElement("button")
      dismiss.type = "button"
      dismiss.className = "conversation-dismiss"
      dismiss.textContent = "×"
      dismiss.setAttribute("aria-label", "Dismiss notification")
      dismiss.addEventListener("click", () => {
        this.toasts.delete(event.id)
        this.showRows()
        this.toggle.focus()
      })
      row.append(open, dismiss)
    }
    return row
  }

  private findAnchor(event: UserInput) {
    const view = this.view()
    if (!view) return
    const doc = view.root.ownerDocument
    const needle = event.selection!
    const nodes: Text[] = []
    // The changes view also shows removed text, which only a comment on
    // removed text quotes
    const walker = doc.createTreeWalker(view.root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        !event.removed && node.parentElement?.closest(".diff-del, .diff-removed, .diff-fold")
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    })
    while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    const text = nodes.map((node) => node.data).join("")
    let offset = text.indexOf(needle)
    if (offset >= 0 && text.indexOf(needle, offset + 1) >= 0) {
      while (offset >= 0) {
        if (
          (!event.prefix || text.slice(0, offset).endsWith(event.prefix)) &&
          (!event.suffix || text.slice(offset + needle.length).startsWith(event.suffix))
        ) break
        offset = text.indexOf(needle, offset + 1)
      }
    }
    if (offset < 0) {
      this.reportError("This passage has changed and could not be located.")
      return
    }
    const range = doc.createRange()
    let cursor = 0
    for (const node of nodes) {
      if (offset >= cursor && offset < cursor + node.length) {
        range.setStart(node, offset - cursor)
      }
      if (
        offset + needle.length > cursor && offset + needle.length <= cursor + node.length
      ) {
        range.setEnd(node, offset + needle.length - cursor)
        break
      }
      cursor += node.length
    }
    this.setOpen(false)
    setHighlight(view, "conversation-anchor", range)
    range.startContainer.parentElement?.scrollIntoView({ block: "center" })
    setTimeout(() => setHighlight(view, "conversation-anchor", null), 2500)
  }

  private atBottom() {
    return this.feed.scrollHeight - this.feed.scrollTop - this.feed.clientHeight < 40
  }
  private showRows() {
    const visible = new Set([...this.toasts.keys()].slice(-3))
    for (const [id, row] of this.rows) row.hidden = !this.open && !visible.has(id)
    if (!this.open) {
      let available = window.innerHeight - 100
      for (const id of [...visible].reverse()) {
        const row = this.rows.get(id)
        if (!row) continue
        available -= row.offsetHeight + 8
        if (available < 0) row.hidden = true
      }
    }
  }
  private setOpen(value: boolean, focus = false, refocus = true) {
    this.open = value
    if (value) this.onOpen()
    this.element.classList.toggle("open", value)
    this.form.hidden = !value
    this.newMessages.hidden = true
    this.empty.hidden = !value || this.rows.size > 0
    this.showRows()
    if (value) {
      this.feed.scrollTop = this.feed.scrollHeight
      if (focus) this.input.focus()
      else this.toggle.focus()
      this.markRead()
    } else {
      this.feed.scrollTop = 0
      if (refocus) this.toggle.focus()
    }
    this.updateStatus()
  }
  private markRead() {
    if (!this.open || document.hidden || !this.snapshot) return
    const bounds = this.feed.getBoundingClientRect()
    let changed = false
    for (const event of this.snapshot.events) {
      if (event.kind !== "activity" || !event.text || this.read.has(event.id)) continue
      const row = this.rows.get(event.id)
      if (!row) continue
      const rect = row.getBoundingClientRect()
      if (
        Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top) >=
          Math.min(32, rect.height)
      ) {
        this.read.add(event.id)
        this.toasts.delete(event.id)
        changed = true
      }
    }
    if (changed) {
      try {
        localStorage.setItem(this.key("read"), JSON.stringify([...this.read]))
      } catch { /* unavailable */ }
      this.updateStatus()
    }
  }
  private updateStatus() {
    const states = this.snapshot?.requests ?? []
    const working = states.filter((state) => state.status === "working")
    const pending = states.filter((state) => state.status === "waiting").length
    const stale = working.some((state) => Date.now() - Date.parse(state.updatedAt) > 120000)
    let status = "ready", text = "Ready"
    if (!this.connected) {
      status = "disconnected"
      text = "Connecting to prose…"
    } else if (!this.snapshot?.agentConnected) {
      status = "disconnected"
      text = "No agent connected"
    } else if (working.length && !stale) {
      status = "working"
      text = "Working…"
    } else if (stale || states.some((state) => state.status === "interrupted")) {
      status = "interrupted"
      text = "No recent update"
    } else if (states.some((state) => state.status === "needs-reply")) {
      status = "needs-reply"
      text = "Needs your reply"
    } else if (states.some((state) => state.status === "error")) {
      status = "error"
      text = "A request needs attention"
    } else if (pending) {
      status = "waiting"
      text = "Waiting for the agent"
    }
    if (pending) text += ` · ${pending} waiting`
    const unread =
      this.snapshot?.events.filter((event) =>
        event.kind === "activity" && event.text && !this.read.has(event.id)
      ).length ?? 0
    this.element.dataset.status = status
    this.status.querySelector(".conversation-status-text")!.textContent = text
    this.status.hidden = !this.open || status === "ready"
    this.toggle.setAttribute("aria-expanded", String(this.open))
    const label = `${this.open ? "Collapse" : "Open"} conversation · ${text}${
      unread ? ` · ${unread} unread` : ""
    }`
    this.toggle.setAttribute("aria-label", label)
    this.toggle.title = label
    this.badge.hidden = !unread && !["needs-reply", "error"].includes(status)
  }

  async send(input: UserInput) {
    // the doc this page shows, as in prose-client.ts
    const file = new URLSearchParams(location.search).get("file")
    // the diff page's server takes comments only with its per-run token
    const token = document.querySelector<HTMLMetaElement>('meta[name="prose-token"]')?.content
    const response = await fetch(file ? `/comment?${new URLSearchParams({ file })}` : "/comment", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { "x-prose-token": token } : {}) },
      body: JSON.stringify(input),
    })
    if (!response.ok) throw new Error(await response.text())
    return await response.json()
  }
  private async submit() {
    const text = this.input.value.trim()
    if (!text || this.sending) return
    const question = this.snapshot?.requests.findLast((state) =>
      state.status === "needs-reply"
    )
    this.sending = true
    const button = this.form.querySelector("button")!
    button.disabled = true
    this.reportError("")
    try {
      await this.send({ kind: "message", text, replyTo: question?.id })
      if (this.input.value.trim() === text) this.input.value = ""
      this.input.style.height = "auto"
      this.saveDraft()
      button.textContent = "Send"
    } catch (error) {
      this.reportError(error instanceof Error ? error.message : "Could not send message")
      button.textContent = "Retry"
    } finally {
      this.sending = false
      button.disabled = false
      this.input.focus()
    }
  }
}
