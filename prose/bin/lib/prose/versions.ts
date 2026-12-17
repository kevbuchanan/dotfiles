// A doc's saved versions: its text at the points a review round starts or
// ends. The server records one when it opens the doc, when the user sends a
// request (the text they were looking at), and when the agent reports done
// (the text after its work). Every disk change would be noise, since helix
// saves on each pause in typing. The log lives beside the doc's comment log
// in XDG state, apart from any repository the doc is in.

export type Version = {
  id: string
  ts: string
  reason: "open" | "request" | "done"
  // The requests the version starts or ends
  requestIds: string[]
  // A request's comment or selection, shortened, for the picker
  note?: string
  text: string
}

export type VersionInfo = Omit<Version, "text">

// Kept per doc. Drafts run to tens of KB, so 100 versions stay a few MB.
export const MAX_VERSIONS = 100

export class VersionLog {
  versions: Version[] = []
  #seq = 0
  private constructor(private path: string) {}

  static async open(path: string) {
    const log = new VersionLog(path)
    let source: string
    try {
      source = await Deno.readTextFile(path)
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return log
      throw error
    }
    for (const line of source.split("\n")) {
      if (!line.trim()) continue
      const version = JSON.parse(line) as Version
      log.versions.push(version)
      log.#seq = Math.max(log.#seq, Number(version.id.slice(1)) || 0)
    }
    return log
  }

  get latest(): Version | undefined {
    return this.versions[this.versions.length - 1]
  }

  // Records the text unless it matches the latest version. Past the cap, the
  // oldest versions drop and the file is written again whole.
  async add(
    text: string,
    reason: Version["reason"],
    requestIds: string[] = [],
    note?: string,
  ): Promise<Version | null> {
    if (this.latest?.text === text) return null
    const version: Version = {
      id: `v${++this.#seq}`,
      ts: new Date().toISOString(),
      reason,
      requestIds,
      ...(note ? { note: note.length > 80 ? note.slice(0, 79) + "…" : note } : {}),
      text,
    }
    this.versions.push(version)
    if (this.versions.length > MAX_VERSIONS) {
      this.versions = this.versions.slice(-MAX_VERSIONS)
      await Deno.writeTextFile(
        this.path,
        this.versions.map((v) => JSON.stringify(v) + "\n").join(""),
      )
    } else {
      await Deno.writeTextFile(this.path, JSON.stringify(version) + "\n", { append: true })
    }
    return version
  }

  get(id: string): Version | undefined {
    return this.versions.find((v) => v.id === id)
  }

  list(): VersionInfo[] {
    return this.versions.map(({ text: _text, ...info }) => info)
  }
}
