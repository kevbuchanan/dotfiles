// The rendered diff's model: two versions of a markdown doc split into their
// top-level blocks, and the blocks matched up. A block that only changed
// pairs with its old self as modified, so the page can mark the changed
// words inside it; any other change is a block removed or added.

import { diffArrays } from "diff"

export type Block = {
  // 0-based [start, end) source lines, as markdown-it maps them
  start: number
  end: number
  src: string
  // The opening token's type, such as paragraph_open or fence
  type: string
}

export type Item =
  | { kind: "same"; old: number; new: number }
  | { kind: "added"; new: number }
  | { kind: "removed"; old: number }
  | { kind: "modified"; old: number; new: number }

type Token = { type: string; level: number; nesting: number; map: [number, number] | null }

// The doc's top-level blocks: every level-0 token that opens a block or is a
// whole block on its own, with the source lines it covers
export function topBlocks(
  md: { parse(src: string, env: object): Token[] },
  text: string,
): Block[] {
  const lines = text.split("\n")
  return md.parse(text, {})
    .filter((t) => t.level === 0 && t.nesting !== -1 && t.map)
    .map((t) => ({
      start: t.map![0],
      end: t.map![1],
      src: lines.slice(t.map![0], t.map![1]).join("\n"),
      type: t.type,
    }))
}

// Blocks whose words the page marks one by one when they change. A changed
// code block, table, diagram or raw HTML block reads better as the old block
// removed and the new one added.
const WORDED = new Set([
  "paragraph_open",
  "heading_open",
  "bullet_list_open",
  "ordered_list_open",
  "blockquote_open",
])
export const wordDiffable = (block: Block) => WORDED.has(block.type)

const normalize = (src: string) => src.replace(/\s+/g, " ").trim()
const words = (src: string) => normalize(src).toLowerCase().split(" ").filter(Boolean)

// Shared words over the longer block's word count, counting repeats
export function similarity(a: string, b: string) {
  const wa = words(a)
  const wb = words(b)
  if (!wa.length || !wb.length) return 0
  const counts = new Map<string, number>()
  for (const w of wa) counts.set(w, (counts.get(w) ?? 0) + 1)
  let shared = 0
  for (const w of wb) {
    const n = counts.get(w) ?? 0
    if (n > 0) {
      shared++
      counts.set(w, n - 1)
    }
  }
  return shared / Math.max(wa.length, wb.length)
}

// A removed block and an added one count as one modified block when they
// are the same kind of block and share at least half their words, or at
// least 30% when they open with the same four words. In the edit history of
// this repo's READMEs, a paragraph rewritten in place kept its opening and
// often fell under half, while sibling bullets written to one pattern
// share many words but open differently.
export const PAIR_THRESHOLD = 0.5
export const OPENING_THRESHOLD = 0.3
const OPENING_WORDS = 4

export function matches(a: string, b: string) {
  const s = similarity(a, b)
  if (s >= PAIR_THRESHOLD) return true
  const wa = words(a)
  const wb = words(b)
  return s >= OPENING_THRESHOLD && wa.length >= OPENING_WORDS &&
    wa.slice(0, OPENING_WORDS).join(" ") === wb.slice(0, OPENING_WORDS).join(" ")
}

// Within one run of changes, pairs removed and added blocks in order, then
// lists the run in reading order: unpaired removed blocks before the added
// ones they sat among, each pair as one modified block.
function hunk(
  oldBlocks: Block[],
  newBlocks: Block[],
  removed: number[],
  added: number[],
): Item[] {
  const pairs: [number, number][] = []
  let from = 0
  for (const r of removed) {
    for (let j = from; j < added.length; j++) {
      const a = added[j]
      if (
        oldBlocks[r].type === newBlocks[a].type && matches(oldBlocks[r].src, newBlocks[a].src)
      ) {
        pairs.push([r, a])
        from = j + 1
        break
      }
    }
  }
  const items: Item[] = []
  let ri = 0
  let ai = 0
  for (const [r, a] of pairs) {
    while (removed[ri] !== r) items.push({ kind: "removed", old: removed[ri++] })
    while (added[ai] !== a) items.push({ kind: "added", new: added[ai++] })
    items.push({ kind: "modified", old: r, new: a })
    ri++
    ai++
  }
  while (ri < removed.length) items.push({ kind: "removed", old: removed[ri++] })
  while (ai < added.length) items.push({ kind: "added", new: added[ai++] })
  return items
}

// Every block of both versions once, in the new version's reading order.
// Blocks compare by their source with whitespace collapsed, so re-wrapping a
// paragraph doesn't count as a change.
export function diffBlocks(oldBlocks: Block[], newBlocks: Block[]): Item[] {
  const changes = diffArrays(
    oldBlocks.map((b) => normalize(b.src)),
    newBlocks.map((b) => normalize(b.src)),
  )
  const items: Item[] = []
  let o = 0
  let n = 0
  let removed: number[] = []
  let added: number[] = []
  const flush = () => {
    items.push(...hunk(oldBlocks, newBlocks, removed, added))
    removed = []
    added = []
  }
  for (const change of changes) {
    if (change.removed) {
      for (let i = 0; i < change.count; i++) removed.push(o++)
    } else if (change.added) {
      for (let i = 0; i < change.count; i++) added.push(n++)
    } else {
      flush()
      for (let i = 0; i < change.count; i++) {
        items.push({ kind: "same", old: o++, new: n++ })
      }
    }
  }
  flush()
  return items
}
