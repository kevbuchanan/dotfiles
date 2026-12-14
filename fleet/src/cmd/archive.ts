// Moving closed task notes into tasks/archive/<YYYY-MM>/, finished backlog
// items and retired decisions into archive/, and converting old-format notes
// to frontmatter.

import { basename, dirname, join, normalize, relative } from "@std/path"
import { Fleet } from "../fleet.ts"
import * as note from "../note.ts"
import { isFile, print, readText, today } from "../run.ts"

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const id = (path: string) => basename(path).replace(/\.md$/, "")

// The path from folder <from> to <to>, both relative to the notes repo. The
// target's last part always stays, so a link to a folder that holds the
// linking note reads ../2026-11 where @std/path's relative() gives "", an
// empty link.
function rel(to: string, from: string): string {
  const t = to.split("/").filter((p) => p && p !== ".")
  const f = from.split("/").filter((p) => p && p !== ".")
  while (t.length > 1 && f.length && t[0] === f[0]) {
    t.shift()
    f.shift()
  }
  return [...f.map(() => ".."), ...t].join("/")
}

// Rewrites the relative markdown links in the notes repo after the moves,
// old path to new path, both relative to the repo: a link from a moved file
// is resolved from where the file was, a link to a moved file follows it,
// and each changed link is made relative to where its file is now. That
// covers notes in different archive months and archived notes that link the
// note just moved. Links outside the repo, web links and anchors stay as
// written. Only files whose text changes are written, so a note open in nvim
// reloads only when one of its links moved.
export function relink(notes: string, moves: Map<string, string>) {
  const back = new Map([...moves].map(([from, to]) => [to, from]))
  const names = [...moves.keys()].map((p) => basename(p))
  for (const file of note.markdown(notes)) {
    const now = relative(notes, file)
    const moved = back.has(now)
    const text = readText(file)
    if (!moved && !names.some((n) => text.includes(n))) continue
    const out = rebase(text, dirname(back.get(now) ?? now), dirname(now), moves, moved)
    if (out !== text) Deno.writeTextFileSync(file, out)
  }
}

// Text's relative links, written from folder <fromDir> and now read from
// <toDir>, both relative to the notes repo, with each link to a moved file
// following it. With all false, only links to moved files change.
function rebase(text: string, fromDir: string, toDir: string, moves: Map<string, string>, all = true) {
  return text.replace(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g, (whole, target: string, frag = "") => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) return whole
    const abs = normalize(join(fromDir, target))
    if (abs.startsWith("../") || abs === "..") return whole
    if (!all && !moves.has(abs)) return whole
    return `](${rel(moves.get(abs) ?? abs, toDir)}${frag})`
  })
}

// A markdown file as headings and the blocks under them. A block is one
// top-level list item with its indented lines, or any other line.
type Section = { heading: string; level: number; blocks: string[][] }

function sections(text: string): Section[] {
  const out: Section[] = [{ heading: "", level: 0, blocks: [] }]
  let fence = false
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const cur = out[out.length - 1]
    if (/^ {0,3}(```|~~~)/.test(line)) fence = !fence
    const h = fence ? null : line.match(/^(#{1,6}) /)
    if (h) out.push({ heading: line, level: h[1].length, blocks: [] })
    else if (!fence && /^\s+\S/.test(line) && cur.blocks.length && /^[-*] /.test(cur.blocks.at(-1)![0])) {
      cur.blocks.at(-1)!.push(line)
    } else cur.blocks.push([line])
  }
  return out
}

// Removes the blocks <take> picks, and every heading whose section lost a
// block and has nothing left, counting subsections, so a fully finished
// group of items goes with its heading. Returns the new text and the
// removed blocks, each with the headings below the title it sat under.
function extract(text: string, take: (block: string[]) => boolean) {
  const secs = sections(text)
  const taken: { trail: string[]; lines: string[] }[] = []
  const touched = new Set<Section>()
  const trail: Section[] = []
  for (const s of secs) {
    while (trail.length && trail.at(-1)!.level >= s.level) trail.pop()
    if (s.level) trail.push(s)
    const keep = s.blocks.filter((b) => !take(b))
    if (keep.length === s.blocks.length) continue
    for (const b of s.blocks.filter((b) => take(b))) {
      taken.push({
        trail: trail.filter((t) => t.level > 1).map((t) => t.heading.replace(/^#+ /, "")),
        lines: b,
      })
    }
    s.blocks = keep
    trail.forEach((t) => touched.add(t))
  }
  if (!taken.length) return { text, taken }
  const empty = (s: Section) => s.blocks.every((b) => !b.join("").trim())
  let out = secs
  for (let changed = true; changed;) {
    changed = false
    out = out.filter((s, i) => {
      if (!touched.has(s) || !empty(s)) return true
      const next = out[i + 1]
      if (next && next.level > s.level) return true
      changed = true
      return false
    })
  }
  const lines = out.flatMap((s) => [...(s.level ? [s.heading] : []), ...s.blocks.flat()])
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n"), taken }
}

// Appends a run's blocks to archive/<name> under a dated heading, each group
// under the trail of headings it came from, with links rewritten for the
// archive folder.
function append(notes: string, name: string, title: string, taken: { trail: string[]; lines: string[] }[]) {
  const dir = join(notes, "archive")
  Deno.mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  const parts = [
    isFile(path) ? readText(path).replace(/\n*$/, "\n") : `# ${title}\n`,
    `\n## Archived ${today()}\n`,
  ]
  let last: string | undefined
  for (const t of taken) {
    const where = rebase(t.trail.join(" > "), ".", "archive", new Map())
    if (where !== last) parts.push(where ? `\n### ${where}\n\n` : "\n")
    last = where
    parts.push(rebase(t.lines.join("\n"), ".", "archive", new Map()) + "\n")
  }
  Deno.writeTextFileSync(path, parts.join("").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n"))
}

// A checked backlog item is finished with once it links no note still in
// tasks/: its tasks were archived, or it never had one, such as an item a
// pairing session checked off when its request merged.
const finishedItem = (b: string[]) =>
  /^[-*] \[[xX]\] /.test(b[0]) && !/\]\(tasks\/[^/)#\s]+\.md[)#]/.test(b.join("\n"))

// A decision whose heading the orchestrator marked (retired ...) or
// (superseded ...)
const retired = /^## .*\((retired|superseded)\b[^)]*\)\s*$/i

// Moves retired decisions to archive/decisions.md, one level down under the
// run's dated heading. decisions.md's entries are level-2 headings, so each
// retired heading takes everything under it, deeper headings included.
function retireDecisions(notes: string, dry: boolean): string[] {
  const path = join(notes, "decisions.md")
  if (!isFile(path)) return []
  const text = readText(path)
  const secs = sections(text)
  // each retired entry with the deeper headings under it
  const entries: Section[][] = []
  for (const s of secs) {
    if (s.level === 2) entries.push(retired.test(s.heading) ? [s] : [])
    else if (s.level > 2 && entries.at(-1)?.length) entries.at(-1)!.push(s)
  }
  const gone = entries.filter((e) => e.length)
  const names = gone.map((e) => e[0].heading.replace(/^## /, ""))
  if (!gone.length || dry) return names
  const drop = new Set(gone.flat())
  const out = secs.filter((s) => !drop.has(s)).flatMap((
    s,
  ) => [...(s.level ? [s.heading] : []), ...s.blocks.flat()])
  Deno.writeTextFileSync(path, out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n"))
  const name = basename(notes)
  append(
    notes,
    "decisions.md",
    `${name} retired decisions`,
    gone.map((e) => ({
      trail: [],
      lines: e.flatMap((s) => [`#${s.heading}`, ...s.blocks.flat()]),
    })),
  )
  return names
}

// Moves finished items out of backlog.md into archive/backlog.md.
function trimBacklog(notes: string, dry: boolean): string[] {
  const path = join(notes, "backlog.md")
  if (!isFile(path)) return []
  const { text, taken } = extract(readText(path), finishedItem)
  if (taken.length && !dry) {
    Deno.writeTextFileSync(path, text)
    append(notes, "backlog.md", `${basename(notes)} finished backlog items`, taken)
  }
  return taken.map((t) => t.lines[0].replace(/^[-*] \[[xX]\] /, "").slice(0, 70))
}

// Moves task notes out of tasks/ once nothing needs them there: closed by
// fleet clear (end set), shipped or not meant to ship (pr set, or ship no),
// no worker still on them, and no note staying in tasks/ that links or
// follows them. The commit records each move as a rename, so history
// follows.
export async function archive(fleet: Fleet, args: string[]) {
  const dry = args[0] === "--dry-run"
  const open = note.open(fleet.notes)
  const held = new Set((await fleet.seats()).map((s) => s.task).filter(Boolean))
  let moved = open.filter((f) => {
    if (!note.get(f, "end")) return false
    // pr and draft ship through a PR the note records; no and push have none,
    // and an abandoned task ships nothing
    const ship = note.get(f, "ship")
    if (["pr", "draft"].includes(ship) && !note.get(f, "pr") && note.get(f, "status") !== "abandoned") {
      return false
    }
    return !held.has(id(f))
  })
  // A note stays while a link to it, or a follows: line naming it, sits in a
  // note that stays. Notes moving together don't hold each other back, and
  // each note dropped here can hold back others, so this runs until nothing
  // changes.
  for (let changed = true; changed;) {
    changed = false
    const staying = open.filter((f) => !moved.includes(f)).map(readText)
    for (const f of moved) {
      const t = escape(id(f))
      const linked = new RegExp(`\\]\\(${t}\\.md\\)|\\(tasks/${t}\\.md\\)|^[Ff]ollows: *${t}$`, "m")
      if (staying.some((text) => linked.test(text))) {
        moved = moved.filter((m) => m !== f)
        changed = true
      }
    }
  }
  const ids = moved.map(id)
  if (dry) {
    // the backlog check reads links as they are, so items whose notes move
    // in this run show up only after it
    const items = trimBacklog(fleet.notes, true)
    const decisions = retireDecisions(fleet.notes, true)
    if (!ids.length && !items.length && !decisions.length) return print("nothing to archive")
    if (ids.length) print("would archive:", ...ids)
    if (items.length) {
      print(
        `would move ${items.length} finished backlog items:`,
        ...items.map((i) => `  ${i}`),
      )
    }
    if (decisions.length) print("would move retired decisions:", ...decisions.map((d) => `  ${d}`))
    return
  }

  // Each note goes into the month it closed, tasks/archive/<YYYY-MM>/, or
  // this month for a note closed before notes recorded `closed:`
  const moves = new Map<string, string>()
  for (const f of moved) {
    let month = note.get(f, "closed").slice(0, 7)
    if (!/^\d+-\d+$/.test(month)) month = today().slice(0, 7)
    const dir = join(fleet.notes, "tasks", "archive", month)
    Deno.mkdirSync(dir, { recursive: true })
    Deno.renameSync(f, join(dir, basename(f)))
    moves.set(relative(fleet.notes, f), relative(fleet.notes, join(dir, basename(f))))
  }
  if (moves.size) relink(fleet.notes, moves)
  // after relink, so items whose notes just moved count as finished
  const items = trimBacklog(fleet.notes, false)
  const decisions = retireDecisions(fleet.notes, false)
  if (!ids.length && !items.length && !decisions.length) return print("nothing to archive")
  const what = [
    ...(ids.length ? [ids.join(", ")] : []),
    ...(items.length ? [`${items.length} backlog items`] : []),
    ...(decisions.length ? [`${decisions.length} decisions`] : []),
  ]
  await fleet.commit(`archive ${what.join("; ")}`)
  if (ids.length) print("archived:", ...ids)
  if (items.length) print(`moved ${items.length} finished backlog items to archive/backlog.md`)
  if (decisions.length) print(`moved ${decisions.length} retired decisions to archive/decisions.md`)
}

// Converts every old-format note, in tasks/ and tasks/archive/, to
// frontmatter and commits. note.set converts a note the first time it
// writes one, so this only hurries the rest along.
export async function migrate(fleet: Fleet, args: string[]) {
  const dry = args[0] === "--dry-run"
  const archived = note.markdown(join(fleet.notes, "tasks", "archive"))
  const old = [...note.open(fleet.notes), ...archived].filter((f) => !note.hasFrontmatter(f))
  if (!old.length) return print("every note has frontmatter")
  if (dry) return print("would migrate:", ...old.map(id))
  for (const f of old) note.migrate(f, fleet.name)
  await fleet.commit(`migrate ${old.length} notes to frontmatter`)
  print("migrated:", ...old.map(id))
}
