import { join } from "@std/path"
import { Doc } from "./docs.ts"
import { MAX_VERSIONS, VersionLog } from "./versions.ts"

function assert(value: unknown, message = "Assertion failed"): asserts value {
  if (!value) throw new Error(message)
}

Deno.test("a version is saved only when the text changed, and reloads", async () => {
  const dir = await Deno.makeTempDir()
  const path = join(dir, "doc.versions.jsonl")
  const log = await VersionLog.open(path)
  assert((await log.add("a", "open"))?.id === "v1")
  assert(
    (await log.add("a", "request", ["r1"])) === null,
    "the same text again saves nothing",
  )
  const v2 = await log.add("b", "request", ["r1"], "x".repeat(200))
  assert(v2?.id === "v2" && v2.note!.length === 80, JSON.stringify(v2))

  const again = await VersionLog.open(path)
  assert(again.versions.length === 2 && again.get("v2")?.text === "b")
  assert(!("text" in again.list()[0]), "the list leaves out the text")
  assert((await again.add("c", "done", ["r1"]))?.id === "v3", "ids continue after a reload")
  await Deno.remove(dir, { recursive: true })
})

Deno.test("past the cap the oldest versions drop, on disk too", async () => {
  const dir = await Deno.makeTempDir()
  const path = join(dir, "doc.versions.jsonl")
  const log = await VersionLog.open(path)
  for (let i = 0; i < MAX_VERSIONS + 5; i++) await log.add(`text ${i}`, "request")
  assert(log.versions.length === MAX_VERSIONS)
  assert(log.versions[0].id === "v6", log.versions[0].id)
  const again = await VersionLog.open(path)
  assert(again.versions.length === MAX_VERSIONS && again.versions[0].id === "v6")
  assert((await again.add("next", "request"))?.id === `v${MAX_VERSIONS + 6}`)
  await Deno.remove(dir, { recursive: true })
})

Deno.test("a doc saves versions when opened, on a request and when work is done", async () => {
  const dir = await Deno.makeTempDir()
  const file = join(dir, "doc.md")
  await Deno.writeTextFile(file, "# One\n")
  const doc = await Doc.open(file, dir, { session: null, port: 0 })
  const sent: { type: string; versions?: { id: string }[] }[] = []
  doc.clients.add({ send: (m: string) => sent.push(JSON.parse(m)) } as unknown as WebSocket)
  assert(doc.versions.latest?.reason === "open")

  await Deno.writeTextFile(file, "# Two\n")
  const { event } = await doc.comment({
    kind: "comment",
    text: "shorter",
    selection: "Two",
  })
  const asked = doc.versions.latest!
  assert(asked.reason === "request" && asked.text === "# Two\n" && asked.note === "shorter")
  assert(asked.requestIds[0] === event.id)
  assert(
    sent.some((m) => m.type === "versions" && m.versions?.length === 2),
    "pages hear of it",
  )

  await Deno.writeTextFile(file, "# 2\n")
  await doc.postActivity({
    kind: "activity",
    phase: "start",
    requestIds: [event.id],
    workId: "w",
  })
  await doc.postActivity({
    kind: "activity",
    phase: "done",
    requestIds: [event.id],
    workId: "w",
  })
  const done = doc.versions.latest!
  assert(done.reason === "done" && done.text === "# 2\n" && done.requestIds[0] === event.id)

  // unsaved editor text is never a version
  doc.showBuffer("# typing\n")
  await doc.comment({ kind: "message", text: "again" })
  assert(doc.versions.versions.length === 3, "nothing changed on disk")
  await Deno.remove(dir, { recursive: true })
})
