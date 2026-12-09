// Starting, listing, stopping and removing fleets.

import { basename, join, resolve } from "@std/path"
import { agentNamed } from "../agent/agent.ts"
import { asPane, isFlag, NEW_FLAGS, type Pane, type Settings } from "../types.ts"
import { Fleet, home, isFleet, opt, root, setOpt, statedir, target, tmux } from "../fleet.ts"
import * as note from "../note.ts"
import * as status from "../status.ts"
import {
  die,
  exists,
  fill,
  isDir,
  isFile,
  output,
  passthrough,
  print,
  readRecord,
  readText,
  realPath,
  removeIfAny,
  run,
  shq,
  sleep,
  succeeds,
  test,
  tilde,
  warn,
  writeAtomic,
} from "../run.ts"

const env = (name: string) => Deno.env.get(name) ?? ""

// The folder as the shell named it: $PWD keeps a symlinked folder's own name,
// which a fleet takes as its default name, where Deno.cwd() resolves it
function logicalCwd(): string {
  const pwd = env("PWD")
  return pwd && realPath(pwd) === realPath(Deno.cwd()) ? pwd : Deno.cwd()
}

export async function attach(name: string) {
  if (env("TMUX")) await tmux("switch-client", "-t", `=${name}:orch`)
  else {
    const code = await passthrough("tmux", ["attach", "-t", `=${name}:orch`])
    if (code !== 0) Deno.exit(code)
  }
}

// pane borders show the seat name and the @agent_state the hooks set
export async function borders(window: string) {
  await tmux("set", "-w", "-t", window, "pane-border-status", "top")
  await tmux("set", "-w", "-t", window, "pane-border-format", " #{pane_title} #{@agent_state} ")
}

// The command typed into a seat's pane. A worker in a git fleet starts in its
// own worktree, which fleet creates on first launch. @agent_cmd holds the
// line without the worktree; lines saved by older versions end in `-w
// <fleet>-<seat>`, which had Claude Code create it, so that is dropped.
export async function launchLine(fleet: Fleet, pane: Pane): Promise<string> {
  const seat = await opt(pane, "@agent_seat")
  let cmd = await opt(pane, "@agent_cmd")
  const suffix = ` -w ${fleet.name}-${seat}`
  if (cmd.endsWith(suffix)) cmd = cmd.slice(0, -suffix.length)
  const repo = fleet.repo
  if (!/^w\d+$/.test(seat) || !repo) return cmd
  return `cd ${shq(await fleet.ensureWorktree(seat, repo))} && ${cmd}`
}

// Claude's own terminal-title updates would overwrite the pane title, so each
// pane keeps the title set here. @agent_cmd is what `restart` relaunches.
async function launch(fleet: Fleet, pane: Pane, seat: string, line: string) {
  await setOpt(pane, "@agent_seat", seat)
  await setOpt(pane, "@agent_cmd", line)
  await tmux("set", "-p", "-t", pane, "allow-set-title", "off")
  await tmux("select-pane", "-t", pane, "-T", `${fleet.name}-${seat}`)
  await tmux("send-keys", "-t", pane, await launchLine(fleet, pane), "Enter")
}

// Creates the fleet-level files beside tasks/ from templates/, leaving any
// that exist as they are, and commits what it adds.
async function fleetFiles(fleet: Fleet) {
  Deno.mkdirSync(join(fleet.notes, "knowledge"), { recursive: true })
  Deno.mkdirSync(join(fleet.notes, "guidance"), { recursive: true })
  let added = false
  for (const f of ["brief.md", "backlog.md", "decisions.md", "knowledge/index.md"]) {
    const dest = join(fleet.notes, f)
    if (exists(dest)) continue
    writeAtomic(dest, fill(readText(join(root, "templates", f)), { SESSION: fleet.name }))
    added = true
  }
  if (added) await fleet.commit(`fleet ${fleet.name}: brief, backlog, decisions and knowledge`)
}

export async function create(args: string[]) {
  // Each flag sets the environment variable of the same setting for this
  // fleet, so flags win and the variables remain the fallback.
  const settings: Settings = {
    FLEET_AGENT: env("FLEET_AGENT"),
    FLEET_WORKERS: env("FLEET_WORKERS"),
    FLEET_WORKER_MODE: env("FLEET_WORKER_MODE"),
    FLEET_ORCH_MODEL: env("FLEET_ORCH_MODEL"),
    FLEET_WORKER_MODEL: env("FLEET_WORKER_MODEL"),
    FLEET_ORCH_EFFORT: env("FLEET_ORCH_EFFORT"),
    FLEET_WORKER_EFFORT: env("FLEET_WORKER_EFFORT"),
  }
  const positional: string[] = []
  const extraRepos: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith("--")) {
      positional.push(arg)
      continue
    }
    let flag = arg
    let value: string
    if (arg.includes("=")) {
      flag = arg.slice(0, arg.indexOf("="))
      value = arg.slice(arg.indexOf("=") + 1)
    } else {
      if (i + 1 >= args.length) die(`${flag} needs a value`)
      value = args[++i]
    }
    if (flag === "--repo") {
      extraRepos.push(value)
      continue
    }
    if (!isFlag(flag)) die(`unknown option ${flag}; see fleet help`)
    settings[NEW_FLAGS[flag]] = value
  }
  const workers = settings.FLEET_WORKERS
  if (workers && !(/^[0-9]+$/.test(workers) && Number(workers) >= 1)) {
    die(`workers must be a whole number from 1: ${workers}`)
  }
  // the agent refuses settings it can't run with, before anything is made
  const agent = agentNamed(settings.FLEET_AGENT)
  agent.check(settings)

  const name = (positional[0] || basename(logicalCwd())).replaceAll(/[.:]/g, "-")
  // the name becomes a tmux session, a notes folder and a state folder, so a
  // path would nest folders under the notes root
  if (!/^[A-Za-z0-9_-]+$/.test(name)) die(`fleet names use letters, digits, - and _: ${name}`)
  const dir = realPath(resolve(positional[1] || logicalCwd()))
  if (await test("tmux", ["has-session", "-t", target(name)])) {
    if (!(await isFleet(name))) die(`${name} is a tmux session but not a fleet`)
    // a fleet started before the fleet-level files existed gets them here
    const fleet = await Fleet.current(name)
    if (isDir(join(fleet.notes, ".git"))) await fleetFiles(fleet)
    // a fleet started before program status reports gets the attach hook here
    await status.hook(name, join(root, "bin", "fleet"))
    await attach(name)
    return
  }

  const count = Number(workers || 6)
  const notes = join(home, name)
  const fleet = Fleet.at(name, notes)
  const rundir = fleet.rundir
  const orch = `${name}-orch`
  Deno.mkdirSync(rundir, { recursive: true })
  Deno.mkdirSync(join(notes, "tasks"), { recursive: true })
  Deno.writeTextFileSync(join(rundir, "notes"), `${notes}\n`)
  Deno.writeTextFileSync(join(rundir, "agent"), `${agent.name}\n`)
  if (!isDir(join(notes, ".git"))) {
    await run("git", ["-C", notes, "init", "-q"])
    await run("git", ["-C", notes, "commit", "-q", "--allow-empty", "-m", `fleet ${name}`])
  }
  await fleetFiles(fleet)

  const workerNames = Array.from({ length: count }, (_, i) => `${name}-w${i + 1}`)
  const render = (prompt: string, seat: string) => {
    const text = fill(readText(join(root, "prompts", prompt)), {
      NAME: seat,
      SESSION: name,
      ORCHESTRATOR: orch,
      WORKERS: workerNames.join(", "),
      COUNT: String(count),
      NOTES: notes,
    })
    Deno.writeTextFileSync(join(rundir, `${seat}.md`), text)
  }

  // the fleet's other repos, where seats may also work
  const primary = (await test("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"]))
    ? await run("git", ["-C", dir, "rev-parse", "--show-toplevel"])
    : ""
  const others = [...new Set(await Promise.all(extraRepos.map(toplevel)))].filter((r) => r !== primary)
  const commands = await agent.prepare({ root, rundir, notes, others, settings })
  // If this call starts the tmux server, the server's environment would carry
  // CLAUDE_CONFIG_DIR into every later pane, fleet or not
  const pane = asPane(
    await run("tmux", [
      "new-session",
      "-d",
      "-s",
      name,
      "-n",
      "orch",
      "-c",
      dir,
      "-P",
      "-F",
      "#{pane_id}",
    ], {
      unset: ["CLAUDE_CONFIG_DIR"],
    }),
  )
  await tmux("set", "-t", target(name), "@fleet", "1")
  await tmux("set", "-t", target(name), "@fleet_notes", notes)
  await status.hook(name, join(root, "bin", "fleet"))
  await borders(`=${name}:orch`)
  render("orchestrator.md", orch)
  await launch(fleet, pane, "orch", commands.orchestrator(orch))

  // nvim on the notes folder, left of the orchestrator. It has no @agent_seat,
  // so seat commands and `fleet status` skip it.
  const editor = await run("tmux", [
    "split-window",
    "-hb",
    "-d",
    "-t",
    pane,
    "-c",
    notes,
    "-P",
    "-F",
    "#{pane_id}",
  ])
  await tmux("set", "-p", "-t", editor, "allow-set-title", "off")
  await tmux("select-pane", "-t", editor, "-T", `${name}-notes`)
  await tmux("send-keys", "-t", editor, "nvim .", "Enter")

  const panes: Pane[] = [
    asPane(
      await run("tmux", [
        "new-window",
        "-d",
        "-t",
        target(name),
        "-n",
        "workers",
        "-c",
        dir,
        "-P",
        "-F",
        "#{pane_id}",
      ]),
    ),
  ]
  for (let i = 2; i <= count; i++) {
    const last = panes[panes.length - 1]
    panes.push(
      asPane(await run("tmux", ["split-window", "-d", "-t", last, "-c", dir, "-P", "-F", "#{pane_id}"])),
    )
    await run("tmux", ["select-layout", "-t", `=${name}:workers`, "tiled"])
  }
  await borders(`=${name}:workers`)

  // a plain shell in the project folder, after the workers. It has no
  // @agent_seat, so seat commands and `fleet status` skip it.
  const shell = await run("tmux", [
    "new-window",
    "-d",
    "-t",
    target(name),
    "-n",
    "shell",
    "-c",
    dir,
    "-P",
    "-F",
    "#{pane_id}",
  ])
  await borders(`=${name}:shell`)
  await tmux("set", "-p", "-t", shell, "allow-set-title", "off")
  await tmux("select-pane", "-t", shell, "-T", `${name}-shell`)

  // each worker gets its own worktree so workers never share a checkout.
  // launchLine reads the repo record to decide each worker's worktree; a
  // record left by an earlier fleet of this name must not outlive a move to a
  // folder that isn't a repo
  if (primary) Deno.writeTextFileSync(join(rundir, "repo"), `${primary}\n`)
  else removeIfAny(join(rundir, "repo"))
  if (others.length) Deno.writeTextFileSync(join(rundir, "repos"), others.join("\n") + "\n")
  else removeIfAny(join(rundir, "repos"))

  for (let i = 1; i <= count; i++) {
    const seat = `${name}-w${i}`
    render("worker.md", seat)
    await launch(fleet, panes[i - 1], `w${i}`, commands.worker(seat))
  }

  await agent.started(fleet, dir)
  await reclaim(fleet)
  await attach(name)
}

// What a worker is told when its session restarts on a task it holds
export const resumed = (id: string, path: string) =>
  `Task ${id}: your session restarted. Read ${path} and continue from its Todo and Log.`

// A fleet started again after its tmux session ended, such as on a reboot or
// after fleet kill, has seats that hold no task while open notes still name
// them. Each seat takes its task back, with the note's base and branch, and
// is told to continue once its session can take messages.
async function reclaim(fleet: Fleet) {
  const seats = await fleet.seats()
  const taken = new Map<string, { pane: Pane; id: string; path: string }>()
  for (const path of note.open(fleet.notes)) {
    if (note.get(path, "end")) continue
    const seat = fleet.seatOf(note.get(path, "worker"))
    if (!seat) continue
    const id = basename(path, ".md")
    const pane = seats.find((s) => s.seat === seat)?.pane
    if (!pane) {
      warn(
        `${id} is open on ${seat}, and this fleet has no ${seat}; start it with more workers to continue ${id}`,
      )
      continue
    }
    const other = taken.get(seat)
    if (other) {
      warn(`${other.id} and ${id} are both open on ${seat}; ${seat} continues ${other.id}`)
      continue
    }
    taken.set(seat, { pane, id, path })
    await setOpt(pane, "@agent_task", id)
    await tmux("select-pane", "-t", pane, "-T", `${fleet.name}-${seat}: ${id}`)
  }
  const deadline = Date.now() + 60_000
  for (const [seat, { pane, id, path }] of taken) {
    while (!(await fleet.agent.ready(pane)) && Date.now() < deadline) await sleep(500)
    if (!(await fleet.agent.ready(pane))) {
      warn(`${seat} did not start within a minute; it holds ${id}, so run fleet bump ${id} once it is up`)
      continue
    }
    await fleet.post({ pane, skill: "worker" }, resumed(id, path))
    print(`put ${id} back on ${seat}`)
  }
}

const pad = (text: string, width: number) => text.padEnd(width)

// A fleet is running while its tmux session exists, and stopped while only
// its state folder does. Fleets from before the state folder have no repo
// record, so their repo and worktrees show as -.
export async function ls() {
  const running = new Set(
    (await output("tmux", ["list-sessions", "-F", "#{session_name} #{@fleet}"]))
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([, flag]) => flag === "1")
      .map(([name]) => name),
  )
  const dirs = (dir: string, keep: (p: string) => boolean) =>
    isDir(dir)
      ? [...Deno.readDirSync(dir)].filter((e) => e.isDirectory && keep(join(dir, e.name))).map((e) => e.name)
      : []
  // notes folders whose fleet has neither a session nor a state folder show
  // as `notes`, so leftovers are visible
  const names = [
    ...new Set([...running, ...dirs(statedir, () => true), ...dirs(home, (p) => isDir(join(p, ".git")))]),
  ].sort()
  if (!names.length) return
  const row = (cols: string[]) =>
    print(`${pad(cols[0], 20)} ${pad(cols[1], 8)} ${pad(cols[2], 9)} ${pad(cols[3], 40)} ${cols[4]}`)
  row(["FLEET", "STATE", "WORKTREES", "REPO", "NOTES"])
  for (const name of names) {
    let st = running.has(name) ? "running" : "stopped"
    const rundir = join(statedir, name)
    if (st === "stopped" && !isDir(rundir)) st = "notes"
    const repo = isFile(join(rundir, "repo")) ? readRecord(join(rundir, "repo")) : "-"
    let notes = join(home, name)
    if (isFile(join(rundir, "notes"))) notes = readRecord(join(rundir, "notes"))
    else if (st === "running") {
      notes = await output("tmux", ["show", "-qv", "-t", target(name), "@fleet_notes"])
    }
    let count = "-"
    if (repo !== "-") {
      count = String(
        recordedRepos(rundir).reduce(
          (n, r) =>
            n + dirs(join(r, ".claude", "worktrees"), (p) => new RegExp(`/${name}-w\\d+$`).test(p)).length,
          0,
        ),
      )
    }
    row([name, st, count, tilde(repo), tilde(notes)])
  }
}

export async function kill(fleet: Fleet) {
  // the seats' SessionEnd hooks would otherwise notify a dying orchestrator
  await tmux("set", "-t", fleet.target, "@fleet_stopping", "1")
  await status.clearAll(fleet.name)
  await tmux("kill-session", "-t", fleet.target)
}

export async function clean(args: string[]) {
  const name = args[0] || die("usage: fleet clean <name> [--branches]")
  const branches = args[1] === "--branches"
  if (await test("tmux", ["has-session", "-t", target(name)])) {
    die(`${name} is running; fleet kill ${name} first`)
  }
  const rundir = join(statedir, name)
  if (!isDir(rundir)) die(`no state for ${name} in ${rundir}`)

  let kept = false
  for (const repo of recordedRepos(rundir)) {
    const wtdir = join(repo, ".claude", "worktrees")
    if (!isDir(wtdir)) continue
    {
      const wts = [...Deno.readDirSync(wtdir)]
        .filter((e) => e.isDirectory && new RegExp(`^${name}-(w\\d+|pair-.+)$`).test(e.name))
        .map((e) => join(wtdir, e.name))
        .sort()
      for (const wt of wts) {
        // read the branch before removal; fleet or a WorktreeCreate hook named it
        const branch = await output("git", ["-C", wt, "symbolic-ref", "-q", "--short", "HEAD"])
        // git refuses to remove a worktree with uncommitted or untracked changes
        if (!(await succeeds("git", ["-C", repo, "worktree", "remove", wt]))) {
          warn(`kept ${wt}`)
          kept = true
          continue
        }
        print(`removed ${wt}`)
        // git branch -d refuses a branch that is not merged, so unmerged work stays
        if (
          branches && branch && !(await succeeds("git", ["-C", repo, "branch", "-d", branch]))
        ) {
          warn(`kept unmerged branch ${branch}`)
        }
      }
    }
  }

  // the repo path is how a later clean finds a worktree that was kept
  if (kept) die(`kept worktrees with changes; commit or discard them, then rerun fleet clean ${name}`)
  Deno.removeSync(rundir, { recursive: true })
  print(`removed ${rundir}. Notes stay in ${join(home, name)}`)
}

// A folder's git toplevel, for recording a repo the same way however it was
// named
async function toplevel(path: string): Promise<string> {
  if (!(await test("git", ["-C", path, "rev-parse", "--is-inside-work-tree"]))) die(`not a git repo: ${path}`)
  return await run("git", ["-C", path, "rev-parse", "--show-toplevel"])
}

// The repos a fleet's state folder records: its own, then the others
function recordedRepos(rundir: string): string[] {
  const own = isFile(join(rundir, "repo")) ? [readRecord(join(rundir, "repo"))] : []
  const others = isFile(join(rundir, "repos"))
    ? readText(join(rundir, "repos")).split("\n").map((l) => l.trim()).filter(Boolean)
    : []
  return [...new Set([...own, ...others])]
}

// fleet repo: the fleet's repos. fleet repo add <path> records another. The
// agent adds it to each seat's launch line, which takes effect when the seat
// restarts.
export async function repo(fleet: Fleet, args: string[]) {
  if (args[0] === "add") {
    const path = await toplevel(args[1] || die("usage: fleet repo add <path>"))
    if (fleet.repos.includes(path)) return print(`${path} is already one of ${fleet.name}'s repos`)
    const record = join(fleet.rundir, "repos")
    Deno.writeTextFileSync(record, `${path}\n`, { append: true })
    for (const { pane } of await fleet.seats()) {
      const cmd = await opt(pane, "@agent_cmd")
      const added = fleet.agent.addDir(cmd, path)
      if (added !== cmd) await setOpt(pane, "@agent_cmd", added)
    }
    return print(`added ${path}; each seat can edit there after fleet restart <seat>`)
  }
  if (args.length) die("usage: fleet repo [add <path>]")
  for (const [i, path] of fleet.repos.entries()) print(i === 0 ? `${path} (the fleet's own)` : path)
}
