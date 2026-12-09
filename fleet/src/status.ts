// Seat states as program status reports, OSC 7501
// (https://www.superlogical.com/rex/docs/build/program-status), so a
// terminal that shows them, such as Rex, marks a fleet whose worker is
// blocked or done. The orchestrator's record is `<fleet>` and each worker's
// is `<fleet>/<seat>`, so workers nest under their fleet.
//
// tmux drops OSC sequences it doesn't know when a pane prints them, so fleet
// writes each report straight to the tty of every client attached to the
// tmux server. A terminal that doesn't know the sequence ignores it. A client
// that attaches later gets the fleet's records from the fleet session's
// client-attached hook, which runs `fleet program-status`; one attached to
// another session gets them at the next change.
//
// This module reads tmux directly, with no import of fleet.ts, so fleet.ts
// can report from setState and setOpt.

import { dirname, fromFileUrl, join } from "@std/path"
import * as note from "./note.ts"
import { isFile, output, run } from "./run.ts"
import type { Pane } from "./types.ts"

// fleet's own folder, for the task-progress hook
const root = dirname(dirname(fromFileUrl(import.meta.url)))

type Report = {
  state: "idle" | "working" | "done" | "blocked" | "error" | "clear"
  kind?: "permission" | "question"
  progress?: number
  msg?: string
}

// a segment of an id is at most 32 bytes
const fits = (segment: string) => new TextEncoder().encode(segment).length <= 32

// base64 of UTF-8 text, with control characters, which make the terminal
// discard the report, turned into spaces and the length capped
function b64(text: string, max: number): string {
  const clean = text.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, " ")
  let bytes = new TextEncoder().encode(clean)
  if (bytes.length > max) {
    bytes = new TextEncoder().encode(
      new TextDecoder().decode(bytes.slice(0, max - 3)).replace(/�$/, "") + "...",
    )
  }
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function sequence(id: string, title: string, r: Report): string {
  const pairs = [`state=${r.state}`, `id=${id}`]
  if (r.state !== "clear") {
    pairs.push("app=fleet", `title=${b64(title, 192)}`)
    if (r.kind) pairs.push(`kind=${r.kind}`)
    if (r.progress !== undefined) pairs.push(`progress=${r.progress}`)
    if (r.msg) pairs.push(`msg=${b64(r.msg, 512)}`)
  }
  return `\x1b]7501;${pairs.join(":")}\x1b\\`
}

// Writes the sequences to every client's tty in one write each, so tmux's own
// output to the client doesn't land inside a report. $FLEET_STATUS_LOG, when
// set, also gets each sequence on a line of its own, for the tests.
async function send(seqs: string[], ttys?: string[]) {
  if (!seqs.length) return
  const log = Deno.env.get("FLEET_STATUS_LOG")
  if (log) Deno.writeTextFileSync(log, seqs.map((s) => s + "\n").join(""), { append: true })
  ttys ??= (await output("tmux", ["list-clients", "-F", "#{client_tty}"])).split("\n").filter(Boolean)
  const bytes = new TextEncoder().encode(seqs.join(""))
  for (const tty of ttys) {
    try {
      const f = Deno.openSync(tty, { write: true })
      try {
        f.writeSync(bytes)
      } finally {
        f.close()
      }
    } catch {
      // a client that detached between the list and the write
    }
  }
}

// The report for one seat, from its state, the task it holds and that
// task's note
async function reportOf(notes: string, state: string, task: string): Promise<Report> {
  const path = task ? join(notes, "tasks", `${task}.md`) : ""
  const hasNote = path !== "" && isFile(path)
  const label = task ? `${task}: ` : ""
  if (!state) {
    return task
      ? { state: "error", msg: `${label}the session ended while it held the task` }
      : { state: "clear" }
  }
  if (state === "restarting") return { state: "working", msg: `${label}restarting` }
  if (state === "waiting") return { state: "blocked", kind: "permission", msg: `${label}waiting for input` }
  if (!hasNote) return state === "busy" ? { state: "working", msg: task } : { state: "idle", msg: task }
  const [done, total, open] = await note.progress(root, path)
  const progress = total ? Math.round((done / total) * 100) : undefined
  if (state === "question" || open > 0) {
    const q = note.section(path, "Questions").find((l) => /^- \[ \]/.test(l))?.replace(/^- \[ \]\s*/, "") ??
      ""
    return { state: "blocked", kind: "question", progress, msg: `${label}${q || `${open} open questions`}` }
  }
  if (state === "stalled") {
    return { state: "blocked", progress, msg: `${label}stalled with ${total - done} unchecked todos` }
  }
  if (state === "busy") return { state: "working", progress, msg: `${label}${done}/${total} todos` }
  switch (note.get(path, "status")) {
    case "done":
      return { state: "done", msg: `${label}done` }
    case "review":
      return { state: "blocked", kind: "question", msg: `${label}waiting for your approval` }
    case "error":
      return { state: "error", msg: `${label}reported an error` }
  }
  return { state: "idle", msg: task }
}

type Seat = { fleet: string; notes: string; seat: string; task: string; state: string }

async function seatAt(pane: Pane): Promise<Seat | undefined> {
  const out = await output("tmux", [
    "display",
    "-p",
    "-t",
    pane,
    "#{session_name}\t#{@fleet}\t#{@fleet_notes}\t#{@agent_seat}\t#{@agent_task}\t#{@agent_state}",
  ])
  const [fleet, flag, notes, seat, task = "", state = ""] = out.split("\t")
  if (flag !== "1" || !seat || !notes) return undefined
  return { fleet, notes, seat, task, state }
}

async function sequenceOf(s: Seat): Promise<string> {
  if (!fits(s.fleet) || !fits(s.seat)) return ""
  const id = s.seat === "orch" ? s.fleet : `${s.fleet}/${s.seat}`
  return sequence(id, `${s.fleet} ${s.seat}`, await reportOf(s.notes, s.state, s.task))
}

// Sends the record of the seat in pane. A pane in no fleet is left alone.
export async function report(pane: Pane) {
  const s = await seatAt(pane)
  if (s) await send([await sequenceOf(s)].filter(Boolean))
}

// `fleet program-status [--pane <id>] [--tty <tty>]`: one seat's record, or
// every seat's, to one client or to all of them
export async function command(fleet: string, args: string[]) {
  const pane = args[args.indexOf("--pane") + 1]
  const tty = args.includes("--tty") ? args[args.indexOf("--tty") + 1] : undefined
  if (args.includes("--pane") && pane) await report(pane as Pane)
  else await reportAll(fleet, tty)
}

// Sends every seat of a fleet, the orchestrator first so its record is the
// workers' parent, to one client's tty or to every client
export async function reportAll(fleet: string, tty?: string) {
  const panes =
    (await output("tmux", ["list-panes", "-s", "-t", `=${fleet}:`, "-F", "#{pane_id}\t#{@agent_seat}"]))
      .split("\n")
      .map((l) => l.split("\t"))
      .filter(([, seat]) => seat)
      .sort(([, a], [, b]) => (a === "orch" ? -1 : b === "orch" ? 1 : 0))
  const seqs: string[] = []
  for (const [pane] of panes) {
    const s = await seatAt(pane as Pane)
    if (s) seqs.push(await sequenceOf(s))
  }
  await send(seqs.filter(Boolean), tty ? [tty] : undefined)
}

// Removes a fleet's records, the orchestrator's and with it every worker's
export async function clearAll(fleet: string) {
  if (fits(fleet)) await send([sequence(fleet, "", { state: "clear" })])
}

// The fleet session's hook that gives an attaching client the fleet's
// records. run-shell shows a command's output in the pane, so it is dropped.
export async function hook(fleet: string, bin: string) {
  await run("tmux", [
    "set-hook",
    "-t",
    `=${fleet}:`,
    "client-attached",
    `run-shell -b "${bin} -s ${fleet} program-status --tty '#{client_tty}' > /dev/null 2>&1"`,
  ])
}
