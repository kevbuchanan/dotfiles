import MarkdownExit from "markdown-exit"
import { diffBlocks, type Item, similarity, topBlocks, wordDiffable } from "./blockdiff.ts"

function assert(value: unknown, message = "Assertion failed"): asserts value {
  if (!value) throw new Error(message)
}

const md = MarkdownExit({ html: true })
const kinds = (oldText: string, newText: string) => {
  const items = diffBlocks(topBlocks(md, oldText), topBlocks(md, newText))
  return items.map((i: Item) => i.kind).join(" ")
}

Deno.test("top-level blocks carry their source lines and type", () => {
  const blocks = topBlocks(md, "# Title\n\nOne\ntwo\n\n- a\n- b\n\n```js\nx\n```\n")
  assert(
    blocks.map((b) => b.type).join() ===
      "heading_open,paragraph_open,bullet_list_open,fence",
  )
  assert(blocks[1].src === "One\ntwo" && blocks[1].start === 2 && blocks[1].end === 4)
  assert(wordDiffable(blocks[2]) && !wordDiffable(blocks[3]))
})

Deno.test("blocks match up as same, added, removed and modified", () => {
  assert(kinds("A one.\n\nB two.\n", "A one.\n\nB two.\n") === "same same")
  assert(kinds("B two.\n", "# New\n\nB two.\n") === "added same", "a first block inserted")
  assert(kinds("A one.\n\nB two.\n", "B two.\n") === "removed same")
  assert(
    kinds("The quick brown fox jumps.\n", "The quick red fox jumps.\n") === "modified",
    "one word changed",
  )
  assert(
    kinds("Alpha beta gamma.\n", "Totally different words here.\n") === "removed added",
  )
  assert(
    kinds("A one.\n\nB two.\n", "A\none.\n\nB two.\n") === "same same",
    "re-wrapping is no change",
  )
})

Deno.test("one list item edited modifies the whole list", () => {
  assert(
    kinds("- one thing\n- two things\n- three\n", "- one thing\n- 2 things\n- three\n") ===
      "modified",
  )
})

Deno.test("a moved paragraph is removed and added", () => {
  const k = kinds(
    "First para here.\n\nSecond para here.\n\nThird para here.\n",
    "Second para here.\n\nThird para here.\n\nFirst para here.\n",
  )
  assert(k === "removed same same added", k)
})

Deno.test("only blocks of the same kind pair", () => {
  assert(kinds("a b c d\n", "# a b c d\n") === "removed added")
  assert(
    kinds("```\na b c\n```\n", "```\na b d\n```\n") === "modified",
    "a fence pairs, unworded",
  )
})

Deno.test("removed blocks come before the added ones they sat among", () => {
  const k = kinds(
    "Keep.\n\nOld intro words here.\n\nGone entirely now.\n\nKeep too.\n",
    "Keep.\n\nOld intro words changed.\n\nBrand new block.\n\nKeep too.\n",
  )
  assert(k === "same modified removed added same", k)
})

Deno.test("similarity counts shared words over the longer block", () => {
  assert(similarity("a b c d", "a b c d") === 1)
  assert(similarity("a b", "a b c d") === 0.5)
  assert(similarity("", "a") === 0)
})

Deno.test("a rewrite that keeps its opening pairs below half shared words", () => {
  const before =
    "The worker also runs the report command so the orchestrator hears about it soon.\n"
  const after =
    "The worker also runs a different command entirely, with new wording throughout here.\n"
  assert(kinds(before, after) === "modified", kinds(before, after))
  // sibling bullets written to one pattern open differently
  const answer =
    "fleet answer T3 sends questions in T3 are answered to the worker, once it is idle\n"
  const bump =
    "fleet bump csv-export sends task csv-export was updated to the worker, after a reboot\n"
  const s = similarity(answer, bump)
  assert(s >= 0.3 && s < 0.5, String(s))
  assert(kinds(answer, bump) === "removed added", kinds(answer, bump))
})
