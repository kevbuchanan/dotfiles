# fleet

`fleet` runs a group of Claude Code sessions in one tmux session: one orchestrator and a set of workers. The orchestrator plans with you and hands out tasks. Workers each take one task at a time in their own git worktree. Task state lives in markdown notes on disk. Messages between seats carry only short signals, such as `Task csv-export: read <path>` and `Report: csv-export done: <summary>`.

```sh
cd ~/code/some-repo
fleet new demo          # tmux session "demo": orchestrator + 6 workers
fleet status            # from any pane in the fleet
fleet kill demo
```

## Requirements

- tmux with the `allow-set-title` pane option. Tested with tmux 3.6a.
- Claude Code 2.1.224 or later on macOS or Linux, for [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- [Deno](https://deno.com) 2 to run `fleet`, which prose also needs, from Homebrew (`brew.txt`) so that it is on PATH in shells that don't activate mise, such as a seat's Bash tool. The first run downloads the locked `@std/path` into Deno's cache.
- `jq`, `git` and `nc` on PATH. fleet and its hooks post to sessions' inbox sockets with `nc -U`, which macOS's `nc` supports; some Linux netcat builds lack `-U`. The hooks use `jq`.
- [diffview.nvim](https://github.com/sindrets/diffview.nvim), optional, for `:FleetDiff!`
- A git repository as the working folder, if workers should get worktrees. Outside a repo, every worker shares the folder, and `fleet clear` closes a task with `end: -`, since there's no commit to record.

## Concepts

**Fleet.** One tmux session marked with the `@fleet` session option. Window `orch` holds nvim on the fleet's notes folder on the left and the orchestrator on the right. Window `workers` holds the worker panes, tiled. Window `shell` holds a shell in the project folder. Several fleets can run at once. `fleet ls` lists them, along with stopped fleets that still have files on disk. A fleet's name becomes its tmux session, notes folder and state folder, so it may use only letters, digits, `-` and `_`. `fleet new` refuses anything else, such as a path.

**Seat.** One pane running one Claude Code session. Seats are named `orch`, `w1`, `w2` and so on. The Claude Code session in seat `w3` of fleet `demo` is named `demo-w3`. That name is the session's [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) address, so the fleet prefix keeps two fleets' orchestrators from claiming each other's workers. The pane title shows the same name.

**Orchestrator.** Plans the work with you, writes task notes, assigns them, and reviews finished work. Its skill, `fleet:orchestrator`, forbids it to implement tasks itself. It drives the workers through the `fleet` command, which its settings allow it to run without prompting.

**Worker.** Takes one task, works its todo list, and reports to the orchestrator with `fleet report`. Each worker runs in [auto mode](https://code.claude.com/docs/en/permission-modes) in its own [git worktree](https://code.claude.com/docs/en/worktrees), on branch `worktree-<fleet>-w<n>`, so workers never share a checkout.

**Task note.** One markdown file per task under `$FLEET_HOME/<fleet>/tasks/<id>.md`, made from `templates/task.md`. The note is the record of the task, with these sections:

- YAML frontmatter with the task's fields, one `key: value` per line: `fleet` and `task`, which name the note's fleet and id; `created` and `closed`, the dates the task was created and closed by `fleet clear` or `fleet abandon`; `guidance`; `repo`, the repo the task works in when it isn't the fleet's own; `ship`, what to do with finished work; `wip`, the ref holding work the task left uncommitted when it closed; `approve`, whether the result waits on your approval; `pr` once one is open; `follows` for a follow-up task; `worker`; `branch`; `base` and `end`, the commits that bound this task's changes on the worker's branch; and `status`
- Goal, Scope and Verify: what to do, which files the worker may edit, and how to check the result
- Todo: a checkbox list the worker checks off as it goes
- Questions: decisions the worker needs from you
- Handoff: what the worker wrote when it finished

Decisions go into the note, not chat. That keeps a task's history in one file you can read, edit and diff, and it keeps chat between seats short.

**Skills.** The protocol each seat follows lives in two [skills](https://code.claude.com/docs/en/skills), `fleet:orchestrator` and `fleet:worker`, in a plugin under `plugin/`. Every seat loads the plugin with `--plugin-dir`, and so does a session `fleet pair` opens, which follows a third skill, `fleet:pair`. Each launch prompt in `prompts/` only names the seat, the fleet and its notes folder, and points at the skill. Every fleet message ends its first line with `(handle per /fleet:worker skill)` or the orchestrator equivalent. A seat reads the skill when it uses it, so an edit to a skill reaches running seats from their next message, without a restart. Loading the plugin with `--plugin-dir` works under any config folder.

**Guidance.** A markdown file of working rules that a task note links in its `guidance:` field. `guidance/default.md` in this folder is the starting set. A fleet's own `<notes>/guidance/default.md`, when present, replaces it for that fleet's new tasks. Workers re-read the note before each todo item, so an edit to the note or its guidance applies from the worker's next item. Write a new guidance file to try a different process on one task without changing the prompts.

**Seat state.** Hooks set the `@agent_state` pane option. The pane border and `fleet status` show it.

| State | Set when |
| --- | --- |
| `idle` | the session starts, or a turn ends with nothing left to do |
| `busy` | a prompt is submitted, or a tool call finishes |
| `waiting` | Claude Code shows a permission prompt or another question in the pane |
| `question` | a turn ends with an open question in the task note |
| `stalled` | a turn ends twice in a row with unchecked todos |
| `restarting` | `fleet restart` is relaunching the seat |

`fleet assign` and `fleet clear` act only on an `idle` seat.

## How it works

### Starting a fleet

`fleet new [name] [dir]` does the following:

1. Creates `$FLEET_HOME/<name>/` as a git repo for task notes, if it does not exist yet.
2. Renders each seat's prompt from `prompts/` into `~/.local/state/fleet/<name>/`, filling in the names of the fleet, the seat, the orchestrator and the workers. In a git repo, it also records the repo's root there for `fleet clean`.
3. Renders two settings files from `settings.json`. Both enable the hooks and allow edits under the notes folder. The orchestrator's file also allows the per-seat `fleet` commands.
4. Creates the tmux session and its `orch` and `workers` windows. In each seat pane it types a `claude` command with `--name`, `--settings`, `--append-system-prompt-file`, `--add-dir <notes folder>` and `--plugin-dir <fleet>/plugin`. Workers also get `--permission-mode`, and in a git repo they start in their own worktree. See "Worker worktrees" below. See the [CLI reference](https://code.claude.com/docs/en/cli-reference).
5. Opens `nvim .` in the notes folder, in a pane left of the orchestrator. That pane is not a seat, so seat commands and `fleet status` skip it.
6. Opens window `shell` after the workers, with a shell in the project folder. It is not a seat either.
7. Turns off `allow-set-title` on each pane, so terminal-title updates from Claude Code or nvim do not replace the pane name.
8. Gives each worker back the open task its note names, when the notes folder already has one. A tmux session that ended with tasks still open, on a reboot or after `fleet kill`, leaves notes with a `worker:` and no `end:`. `fleet new` sets the task on that seat, keeps the note's Base and branch, and once the seat's session is up, sends it `Task <id>: your session restarted. Read <path> and continue from its Todo and Log.` It waits up to a minute in all for the seats' sessions. It warns about a note whose seat the fleet doesn't have, such as w7 in a fleet of six, and about a second open note on one seat.

Claude runs inside the pane's shell. When Claude exits, the pane stays open at a prompt.

Claude Code asks every session to trust each `--add-dir` folder it doesn't trust yet, and the answer lasts for that session only. Trust is saved as `hasTrustDialogAccepted` in `.claude.json`, under `$CLAUDE_CONFIG_DIR` when set and otherwise in `~`. A trusted folder covers the folders below it, but only within one git repo, and each notes folder is a repo of its own. So before step 4, `fleet new` adds the notes folder to `.claude.json` as trusted, the same entry the prompt's "Yes, trust it" saves, and prints that it did. It writes a temporary file and renames it over `.claude.json`, as Claude Code does. If another session saves the file at the same moment, the entry can be lost, and the seats prompt again. A repo added with `--repo` that isn't trusted gets a warning instead, and in a terminal `fleet new` asks before starting. To trust such a repo, start `claude` in it once and choose "Yes, trust it".

### Worker worktrees

fleet creates each worker's worktree, `<repo>/.claude/worktrees/<fleet>-w<n>`, the first time the seat launches in a git repo or takes a task in one of the fleet's other repos. It creates it the way `claude -w <fleet>-w<n>` would. If the repo has a [`WorktreeCreate` hook](https://code.claude.com/docs/en/hooks) in `.claude/settings.local.json`, `.claude/settings.json` or the user's Claude Code settings, fleet runs that hook with the input Claude Code sends, `{"name", "cwd"}` on stdin, from the repo root, and the hook picks the branch name and base commit and may provision the worktree. The hook must print the worktree's path. Without a hook, fleet runs `git worktree add` on a new branch `worktree-<fleet>-w<n>` from the repo's default branch. Either way fleet records the seat's branch in the state folder's `branches` file, which `fleet assign` and task branches use to put the worktree back on the seat's own branch.

Every launch, including `fleet restart`, starts the worker with `cd <worktree> && claude ...`. An existing worktree is reused, so a fleet started again under the name of one whose worktrees were never cleaned picks them up, and a hook that refuses an existing name never runs twice. Launch lines saved by older versions end in `-w <fleet>-w<n>`, which fleet drops.

### Tasks in more than one repo

A fleet has one repo of its own, the folder `fleet new` starts in, where each worker's session runs. It can also work in other repos:

- `fleet new ... --repo <path>`, repeated for each, or `fleet repo add <path>` on a running fleet, records another repo in the state folder's `repos` file. Each seat's launch line gets `--add-dir <repo>`, so its Claude session may edit there. A seat started before `fleet repo add` gets it at its next `fleet restart`. `fleet repo` lists the fleet's repos.
- `fleet task <id> --repo <path> <title>` records `repo:` in the note. A task without one works in the fleet's own repo. `fleet task --from` gives a follow-up its source's repo, and `fleet assign` refuses a follow-up whose repo differs from its source's.
- `fleet task <id> --start <ref> [--branch <name>]` gives the task a branch of its own, for work that builds on something other than the default branch, such as a stack on open merge requests. The note records `start:` and `branch:`, named after the task unless `--branch` names it, and `--branch` alone starts from the default branch. `fleet assign` fetches origin and checks the branch out in the seat's worktree from the start, with no upstream, so a plain `git push` can't reach the start's request. It skips the default-branch sync, and `base:` is the branch's head, so `fleet diff` shows only the task's work. A branch that already exists continues when it contains the start, and assign refuses one that doesn't. `fleet clear` and `fleet abandon` record `end:` on the task branch and put the worktree back on the seat's branch, so a pair or a follow-up on another seat can check the task branch out. A follow-up made with `--from` continues the branch from the task's end.
- `fleet assign` gives the seat a worktree in the task's repo the first time, `<repo>/.claude/worktrees/<fleet>-w<n>`, on branch `worktree-<fleet>-w<n>` from that repo's default branch. It syncs that worktree and records `base:` there, and the task message names the worktree. The worker skill says to do all of the task's work in it.
- `fleet diff`, `fleet clear` and `fleet abandon` with the saved uncommitted work, `fleet path`, `fleet shell`, `fleet pair` and the follow-up checks use the task's repo. `fleet path` and `fleet shell` use the repo of the task the seat holds. `fleet clean` removes the fleet's worktrees in every repo, and `fleet ls` counts them all.

One task works in one repo. Work that spans repos becomes a task per repo, linked with `--from` or from each Goal.

### The task loop

1. You agree on work with the orchestrator.
2. The orchestrator runs `fleet task csv-export <title>` and fills in the note.
3. The orchestrator runs `fleet assign w2 csv-export`. It refuses a seat that still holds a task, a task another seat holds, an open task that names a worker, and a closed task. `fleet` brings the worker's branch up to date with the default branch (see "Starting from the default branch" below), fills in the note's `worker` and `branch` keys, records the branch's commit as Base, commits the notes repo, records `csv-export` in the seat's `@agent_task` option, and sends `Task csv-export: read <path>` to the seat.
   `fleet assign csv-export` with no seat picks one: the worker of the task the note follows when that worker is free, and otherwise the lowest-numbered free worker. A free worker is idle, can take messages and holds no task. It prints the seat it chose. Two of these run at once can pick the same seat, so the orchestrator, which assigns in parallel, names the seat.
4. The worker works the Todo list and checks items off in the note as it finishes them.
5. When every item is checked, the worker writes Handoff and runs `fleet report csv-export done "<summary>"`.
6. The orchestrator reads the handoff, has a subagent review the task with `fleet diff csv-export`, reports to you, and runs `fleet clear w2`. That records the worker branch's commit as the note's End, warning if the worktree has uncommitted changes that End won't include, types `/clear` and drops the seat's task, so the next task starts with empty context. Anything the next task needs travels in the notes.

### The todo check

The `Stop` hook (`hooks/todo-check`) runs `fleet signal stop` when Claude ends a turn, and fleet reads the seat's current task note.

- With unchecked todos and no open question, it blocks the stop and tells Claude how many items remain. See [hooks](https://code.claude.com/docs/en/hooks).
- If Claude stops again straight after that, the hook lets the stop through, marks the seat `stalled` and sends the orchestrator a notice. Blocking only once means a confused worker can't loop forever.
- With an open question, the stop goes through and the seat shows `question`.
- While the worker has subagents or background commands still running, a stop with unchecked todos goes through without a block or a stall, and the seat stays `busy`. The worker ends its turn to wait, and the work's result starts its next turn. The hook passes Claude Code's `transcript_path`, and fleet counts the background launches there that have no finished task notification yet.

`hooks/task-progress` counts only top-level checkbox lines under `## Todo` and `## Questions`. `fleet status` uses it too.

### Questions

A worker that needs a decision writes it in the note and stops:

```md
## Questions

- [ ] Q1: Which session store?
  - Context: sessions must survive a deploy, and the app already runs Postgres.
  - [ ] Postgres (recommended): no new service to run
  - [ ] Redis
  - [ ] Something else, or talk it through (write below)
```

The worker also runs `fleet report csv-export blocked "<the question>"`, so the orchestrator hears about it. Answer on a nested line, such as `  - Postgres, with a cleanup job for expired rows`, checking an option or not, and then check the question line. The written answer wins over a checked option. To ask the worker something back, check `Something else`, write the question, and check the question line. The worker replies and opens a follow-up question. The worker has stopped and gets no new turn until a message arrives, so tell it:

- `fleet answer csv-export` sends `Questions in csv-export are answered: re-read <path>` to the worker. It refuses unless the worker is still on csv-export, its seat is in state `question`, and no question in the note is left open.
- In nvim, saving a task note runs `fleet answer` for it. Answering in the notes pane and saving is enough. A save that doesn't meet those conditions does nothing and shows nothing, so ordinary edits are unaffected.

The orchestrator may run `fleet answer` too. Edits made outside nvim need `fleet answer` by hand.

### Results that need approval

A research or planning task ends with your decision. The orchestrator sets `approve: yes` on such a task, and on any task you say needs sign-off. Its worker finishes the work and the Handoff, writes the questions the result leaves under `## Questions`, and runs `fleet report csv-export review "<the result>"`. fleet then:

1. refuses while todos are unchecked
2. adds an approval question, last under `## Questions`, replacing any earlier one:

   ```md
   - [ ] Approve: is the result in the Handoff approved? Check one option, then this line.
     - [ ] approve
     - [ ] approve with the changes in my answers above
     - [ ] cancel
   ```

3. sets `status: review` and tells the orchestrator, which tells you which note to answer

The seat shows `question`, and the tree and board flag the note. Answer every question, check an option under `Approve:` and then its line, and save. The save runs `fleet answer`, as for any question:

- **approve:** the worker writes the decision into the Handoff and reports `done`. The orchestrator records the decision in `decisions.md`, turns the approved work into `backlog.md` items, and clears the seat.
- **approve with the changes:** the worker makes them, then reports `review` again if the result changed, or `done`.
- **cancel:** the worker reports `done "cancelled: ..."`, and the orchestrator runs `fleet abandon`, so the note records `status: abandoned`.

Two guards keep such a task open until you answer: `fleet report done` refuses while a question is open, and on an `approve: yes` note until `Approve:` is checked. `fleet clear` refuses a seat whose task has an open question. `fleet abandon` still closes it.

### Starting from the default branch

`fleet assign` updates the worker's worktree before it records Base, so each task starts from the current default branch and its diff holds only its own work:

1. It fetches `origin`, when the repo has one. A failed fetch prints a warning and the update uses the refs already on disk.
2. It finds the default branch: `origin`'s HEAD, else `main` or `master`.
3. A branch with no commits of its own fast-forwards to it. A branch that still carries earlier tasks gets it merged in.
4. A merge conflict aborts the merge and refuses the assignment, with the note unchanged. Resolve it in `fleet shell <seat>`, or assign with `--no-sync`.

A worktree with uncommitted changes is left as is, with a warning. `fleet assign --no-sync` skips the update. Workers don't pull the default branch in themselves during a task, so Base stays accurate.

### Shipping

The note's `ship:` field tells the worker what to do with finished work, after the Verify steps pass and Handoff is written:

| Ship | The worker |
| --- | --- |
| `no`, the default | doesn't push |
| `push` | pushes its branch to `origin` |
| `pr` | pushes and opens a pull request, with `gh pr create` or, for a GitLab remote, `glab mr create` |
| `draft` | does the same as `pr`, opened as a draft |

Nothing of fleet reaches the repo or the remote. The worker names the pushed branch and writes commits, PR titles and PR descriptions in the repo's own conventions, from its CLAUDE.md, AGENTS.md and skills, without the task id, seat, session name or a line saying fleet produced the work. It pushes `HEAD` to that branch name, since its local branch is named after its seat. With no convention, the branch is named after the change. `fleet assign`'s sync merge is titled `Merge branch '<default>'`. The note records the PR's URL as `pr:`, and the worker includes it in its `done` report. It never force-pushes.

The orchestrator sets `ship:` from your direction when it writes the task, and sets anything other than `no` only when you've asked for it. To ship a task that finished unshipped, change the field and run `fleet bump <id>`. A PR from a worker's branch includes every earlier task on it that the default branch doesn't have yet, and the worker lists those in the PR body.

### Follow-up work

Where follow-up goes depends on whether the worker has been cleared from the task.

**Before `fleet clear`:** the worker still has the task and its context. Add unchecked items to the note's Todo list, then wake the worker:

- `fleet bump csv-export` sends `Task csv-export was updated: re-read <path>` to the worker. It refuses unless the worker is still on csv-export. A stopped worker starts a turn when the message arrives, and a busy one reads it between tool calls, so the seat's state doesn't matter.
- An open task can lose its seat while the worker never finished, such as when the tmux server dies. The note still names the worker, but no seat holds the task. `fleet bump csv-export` then puts csv-export back on the seat the note names, if that seat is idle and holds no other task. It keeps the note's Base and branch, skips the default-branch sync, and sends `Task csv-export: your session restarted. Read <path> and continue from its Todo and Log.` `fleet assign` refuses such a task, because reassigning would overwrite Base and drop the earlier work from `fleet diff`.
- `:FleetBump` in nvim saves the note and bumps its worker. `<Leader>b` runs it. From a `:FleetDiff!` tab or a file in a worker's worktree, it bumps that task's worker. With a task id, `:FleetBump csv-export` works from any buffer inside a fleet.

The worker works the new items, updates Handoff and reports `done` again. Saving a note does not bump the worker, because a save often comes mid-edit. Bump once the follow-up is written.

`:FleetClear` and `:FleetAbandon` in nvim close a task from its note. Each runs `fleet clear` or `fleet abandon` on the seat that holds the task now. A note's `worker:` may name a seat that has since moved on to another task, so these commands don't use it. `:FleetAbandon` asks before it runs. Both save the note first and reload it afterward, since fleet writes `end:`, `closed:` and `status:` into it. With an argument, each takes a task id or a seat, and with none, it finds the task the way `:FleetBump` does.

**After `fleet clear`:** the task is closed. Its End is recorded and its worker's context is gone. Put follow-up in a new task that starts from the closed one:

- `fleet task csv-export-2 --from csv-export` creates csv-export-2 with `follows: csv-export` in its frontmatter, csv-export's Scope and Verify sections, and a Goal that links csv-export's note and says to read its Handoff first. A title after the id replaces the default `follow-up to csv-export`. It refuses a source that's still open, since a follow-up starts after the earlier task closes; add the work to that note and bump it.
- `:FleetFollowUp` in nvim, run from csv-export's note, does the same and opens the new note. It picks the next free numbered id, `csv-export-2` after `csv-export` and `csv-export-3` after `csv-export-2`, and takes an id and title as arguments too. Run with no id while a follow-up of csv-export has no worker yet, it opens that one instead, so a second run doesn't make a duplicate. `:FleetFollowUp!` creates another.
- `:FleetAssign` in nvim, from the new note, runs `fleet assign` once the Todo is filled in. It refuses a Todo that still has only the template's blank item. With no seat, it runs `fleet assign <id>`, which picks the seat that did the task the note follows, whose branch has that work.
- Fill in the new Todo list and assign it. The follow-up gets a fresh context and its own Base and End, so `fleet diff csv-export` and `fleet diff csv-export-2` each show one round, and the `follows` keys chain the rounds.

A follow-up builds on the earlier task's code, so `fleet assign` checks that the worker's branch already contains the earlier task's End commit. If it doesn't, assign refuses and names the two ways out: assign to the earlier task's worker, or merge the earlier task's branch into this worker's branch first. It also refuses a follow-up to a task that is still open; add the work to that task and bump it.

`fleet assign` refuses a task that already has an End: reassigning it would overwrite Base, and `fleet diff csv-export` would lose the closed work.

fleet has no command that reopens a closed task with its old conversation. The handoff carries what the follow-up needs.

The orchestrator owns follow-up. Tell it what's needed, and it writes the items into the note and bumps the worker, so the decision lands in the note and not only in chat.

### Working in a worker's checkout

Each worker's Claude session runs in its worktree, `<repo>/.claude/worktrees/<fleet>-w<n>`. The launch line changes the pane's shell into it first, so the shell is there when Claude exits.

- `fleet path w2` prints the worktree path, such as `cd "$(fleet path w2)"` in a shell or ``:e `fleet path w2`/docs/design.md`` in nvim.
- `fleet shell w2` opens a tmux window named `w2-shell` in the worktree and switches to it. `fleet shell w2 nvim .` opens an editor there, and any other command works the same way. The window is not a seat, so `fleet status` and the seat commands skip it. Running `fleet shell w2` again switches to the open window. In nvim, `:FleetShell w2` runs it, and `:FleetShell` with no seat uses the worker the current buffer belongs to: a file in its worktree, or a task note that names it. `:FleetShell nvim .` opens nvim in that worker's worktree.
- `fleet pair csv-export`, or `:FleetPair` in nvim, opens a window named `csv-export-pair` for working the task with an agent yourself. The left pane runs `nvim .` and the right pane an interactive `claude`, both in a checkout at the state csv-export's note records:
  - **While csv-export's worker holds it:** the worker's worktree, where the work is in progress.
  - **Otherwise:** a worktree of its own, `.claude/worktrees/<fleet>-pair-csv-export`. A worker's worktree moves on to its next task, so it no longer shows csv-export. The new worktree checks out the note's `branch:` when that branch contains `end:` and no other worktree has it, so new commits continue the branch. Otherwise it is detached at `end:`. A follow-up nobody has started starts from the end of the task it follows, and a task with no end from the default branch. A pair worktree made earlier is reused as it is, since it may hold your work.

  Claude starts with the fleet plugin loaded and a prompt that names csv-export's note, the commit the checkout is on, and how many commits it is past `end:`, and points it at the `fleet:pair` skill. The skill describes the notes folder and how the session sends work back: planned work as `backlog.md` items the orchestrator can turn into tasks cold, findings as `knowledge/` pages, decisions in `decisions.md`, and a `pair:` line in the task note's Log. After each commit, push, or change to a pull or merge request, the session also updates the `backlog.md` item that tracks the task and sends the orchestrator a one-line `Pair:` report, so the orchestrator plans from the branch's current state. It leaves seat commands, other tasks' notes and the notes repo's commits to fleet. The prompt follows `--`, because `--add-dir` takes any number of folders and would read the prompt as one.

  The pair panes get the fleet's config folder in their environment, taken from the orchestrator's launch line, so a `claude` started there again by hand runs under it too. The session runs without fleet's settings or hooks, and the window has no seat, so `fleet status` skips it.

  While the worker still holds csv-export, fleet warns that both agents share the checkout, and the prompt tells Claude to check `git status` before editing. `fleet pair w2` opens the task w2 holds. Running it again switches to the open window.

- **Other checkouts.** `fleet pair` takes one of three options in place of the task's own state, with or without a task:
  - `--branch <ref>` makes a worktree of its own, `.claude/worktrees/<fleet>-pair-<task or ref>`, in the task's repo or the fleet's. It checks out the branch when no other worktree has it, makes a local branch tracking `origin/<ref>` when only origin has it, and otherwise detaches at the ref. An existing pair worktree is reused only when it is already at that ref.
  - `--dir <path>` uses an existing folder as it is, such as a checkout you already have. fleet makes no worktree there, and warns when the folder is a seat's worktree whose seat holds a task.
  - `--pr <ref>` pairs on a pull or merge request. The reference is a URL, `owner/repo#431`, `group/project!45`, or a bare `#431`, `!45` or `431` for the task's repo or the fleet's. With a task and no reference, it uses the note's `pr:`. fleet finds the local clone by origin's configured URL: the task's repo, then the fleet's repos, then the checkouts under `$FLEET_REPO_DIRS`, colon-separated and searched two levels deep, `~/code` by default. It refuses when none matches, and `--dir` points it at one. `gh pr view` or `glab mr view` gives the branch, run in the clone, so they use its remote and your login there. A request from the same repo gets its branch checked out tracking origin's, so commits pushed from the session update it. A fork's, or one whose branch another worktree has, is detached at the request's head. The prompt names the request, its URL and branch, and the command that reads its review threads.

  Without a task, the window is named `<pr-N | ref | folder>-pair`, and the prompt leaves out the note but keeps the `fleet:pair` skill. In nvim, `:FleetPair #431`, `:FleetPair !45` or `:FleetPair <url>` pair on a request, `:FleetPair csv-export <ref>` on a branch for a task, `:FleetPair #` on the current note's `pr:`, and `:FleetPair` from a file in no task's checkout pairs on that file's checkout.
- `:Prose <fleet>-w2` in nvim, on a file in that worktree, opens a [prose](../prose/README.md) review whose comments go to that worker.

Typing `! <command>` in a worker's Claude pane also runs a command in its worktree, but the output becomes part of that worker's conversation and uses context it needs for its task. `fleet shell` keeps your inspection out of the worker's context.

Both commands need the repo record that `fleet new` writes for a fleet started in a git repo, and the worktree must exist. Claude Code creates it when the worker's session starts.

### The notes folder

Each fleet's notes folder, `$FLEET_HOME/<fleet>/`, holds the fleet's own record beside its task notes. `fleet new` creates the files below from `templates/` when they're missing and leaves existing ones alone. On a fleet that's already running, `fleet new <name>` adds any that are missing and then switches to it, which is how a fleet started before these files existed gets them.

| Path | Holds | Written by |
| --- | --- | --- |
| `brief.md` | the fleet's goal, constraints, what done means, a Status section on where things stand, and a closing summary | the orchestrator, with you |
| `backlog.md` | planned work not yet turned into tasks, each item linking its task once created | the orchestrator |
| `decisions.md` | dated decisions that apply beyond one task | the orchestrator |
| `knowledge/` | durable findings about the code and environment, one topic per page, listed in `knowledge/index.md` | the orchestrator, from task Handoffs |
| `artifacts/<id>/` | a task's deliverables that are not committed to the repo, such as a review page or a report, linked from its Handoff | the task's worker, or a pairing session |
| `guidance/` | this fleet's working rules | you or the orchestrator |
| `tasks/` | one note per task | the orchestrator and the task's worker |
| `tasks/archive/<YYYY-MM>/` | closed notes moved out by `fleet archive`, by the month they closed | fleet |
| `archive/backlog.md`, `archive/decisions.md` | finished backlog items and retired decisions moved out by `fleet archive`, under the date of each run | fleet |

Seats read these through links, not all at once. A task note links, under its Goal, only the knowledge pages and decisions that task needs. The worker skill tells workers to read what their note links and leave the fleet-level files to the orchestrator. That keeps each worker's context to its task and what it depends on.

### Fleet workflows

- **Kickoff.** On a new fleet, the orchestrator fills in `brief.md` with you before planning, then writes the first items into `backlog.md`.
- **Planning.** Backlog items become tasks through `fleet task`. The orchestrator checks the item off and links the note.
- **Moving findings up.** A worker's Handoff ends with a `### Worth keeping` list. When the task is done, the orchestrator moves those findings into a `knowledge/` page and moves decisions into `decisions.md`, before `fleet clear`. The next worker reads the page instead of rediscovering it.
- **The orchestrator's context.** The orchestrator's context grows across the whole fleet, so its skill treats the notes folder as the fleet's memory and its context as disposable:
  - It writes each change to `brief.md`'s Status, `backlog.md`, `decisions.md` or the task's note in the turn the change happens, so a `/clear`, a compaction or a crash loses nothing.
  - It runs a subagent for reads much larger than their result, such as reviewing `fleet diff <id>` or searching the code to answer a worker's question, and keeps only the subagent's verdict.
  - It reads the note section a step needs, the Handoff for `done` and the Questions for `blocked`, and gets seat state from `fleet status` instead of remembering it.
  - It keeps `brief.md`'s Status to where things stand now, rewritten as things change. Task notes' Logs and git keep the history. `fleet status` warns once the section passes 4,000 characters, because the orchestrator reads it at the start of every session.
  - Between phases, it runs `fleet archive` and asks you to run `fleet clear orch`. It can't clear itself, because `fleet clear` needs an idle seat. Its launch prompt tells it to read `brief.md` and `backlog.md` and run `fleet status` at the start of every session, including after a clear.
- **Archiving.** `fleet archive` moves task notes into `tasks/archive/<YYYY-MM>/`, the month of their `closed:` date, when all of these hold: the note is closed (it has an End), it's shipped or not meant to ship (`ship:` is `no` or `push`, or for `pr` and `draft` it has a `pr:` value), no worker is still on it, and no note staying in `tasks/` links to it or follows it. Notes archived in the same run don't hold each other back, so a closed follow-up and the task it follows move together. It rewrites every relative markdown link in the notes repo that the moves change: links from the moved notes, links to them from the fleet files and from notes archived earlier, and links between notes in different month folders. Then it commits, and git records each move as a rename. `--dry-run` lists what it would move. A note closed before notes recorded `closed:` goes into the current month. Live work stays in `tasks/`, one folder, which the board and the tree's icons cover, and only the history is split by month. Lookups by task id, such as `fleet diff`, `fleet task --from` and the check for an existing id, find archived notes too, in any month folder or flat in `tasks/archive/`, where notes archived before month folders stay. `fleet assign` refuses an archived task, and the save hook does nothing for an archived note, and `:FleetBump` reports that no worker is on it.

  The same run trims the two fleet files that only grow. In `backlog.md`, a checked item moves to `archive/backlog.md` once it links no note still in `tasks/`. That covers an item whose tasks were just archived and one checked off without a task. The item's indented lines go with it, and a heading left with nothing under it goes too. In `decisions.md`, an entry whose heading ends in `(retired ...)` or `(superseded ...)` moves to `archive/decisions.md`. The orchestrator adds that mark when a decision stops applying. Moved text keeps the heading trail it sat under, and its links are rewritten for the `archive/` folder. `--dry-run` lists these too.
- **Closing.** When the goal is met, the orchestrator writes the closing summary in `brief.md` and tells you. You stop the fleet with `fleet kill` and remove its worktrees with `fleet clean`. The notes folder stays as the record.

### Frontmatter

A note's fields live in YAML frontmatter at the top:

```markdown
---
fleet: shop
task: pay-1022-retry-queue
created: 2026-11-03
closed:
guidance: /Users/kbuchanan/dotfiles/fleet/guidance/default.md
ship: pr
worker: shop-w6
branch: worktree-shop-w6
base: 6e3cad74...
end:
status: blocked
---

# pay-1022-retry-queue: retry queue
```

`fleet:` and `task:` mark the file as a fleet note. nvim's commands, the save hook and the tree column read them, so nothing depends on where the note is kept, including `tasks/archive/`. Each value is one plain line. `fleet` reads and writes the lines themselves, in `src/note.ts`, without a YAML library, because `nvim/lua/fleet/note.lua` and the hooks read the same lines and a YAML dumper would quote or reflow values such as URLs. The paths, shas, branch names and URLs stored here need no quoting.

Notes from before frontmatter kept `Key: value` lines under their title. `fleet` still reads those. The first time `fleet` writes to one, it converts the note, and `fleet migrate` converts every old note in a fleet at once and commits. `--dry-run` lists them first. The prose page shows frontmatter as a `yaml` code block.

### Note state in nvim

Two views show task notes' state, both through public APIs, from the frontmatter.

**In nvim-tree,** from `fleet/nvim/lua/fleet/tree.lua`:

- **Sign:** each fleet note gets a status icon in the sign column, left of its name, so the name keeps its full width in a narrow tree. The icons are an empty circle for `assigned`, a spinner for `progress`, a question mark for `blocked`, an eye for `review`, a cross for `error`, a check for `done` and a no-entry sign for `abandoned`, each in its own color. nvim-tree's git icon stays beside the name.
- **Name tint:** the name of a note that is blocked, in review or errored is highlighted.
- **Details:** with the cursor on a note, the command line shows its id, worker, status, todos with any open questions, and PR link, cut to the window's width.
- **Mechanics:** the icon and tint come from an nvim-tree decorator, registered in `vimrc` after Git, and the details from `api.tree.get_node_under_cursor()`. nvim-tree redraws when a file in the folder changes, and every status change is a write to the note, so the icon stays current.
- **Sign names:** nvim-tree names each sign after its icon's highlight group, so fleet defines its own groups, `FleetTreeDone` and so on, linked to the diagnostic colors. A sign named `DiagnosticWarn` collides with nvim's own.
- **Glyphs:** they're written as Lua `\u{...}` escapes, because private-use characters don't survive every editor and tool.

**`:FleetBoard [fleet]`,** from `fleet/nvim/lua/fleet/board.lua`, opens a buffer listing one fleet's tasks, with the tasks that need attention first:

```
fleet shop  3 tasks
<CR> open  d diff page  D side by side  t terminal diff  b bump  f follow-up  c clear  X abandon  a archived  r refresh  q close   (age from created)

? blocked   search-index          w2           1/3 ?1   2d       search index
~ progress  csv-export            w3 waiting   0/1      0d       cart export
* done      pay-1022-retry-queue  w1           2/2      5d   PR  retry queue
```

- **Columns:** status with its icon (drawn as `?`, `~` and `*` here), task id, worker with the seat's live state from tmux, todos with open questions, a PR mark, the task's age in days from `created:`, and the note's title. Archived tasks, with `a`, are marked `[archived]`.
- **Order:** error, then blocked and review, then progress and assigned come before done.
- **Keys:** `<CR>` opens the note in the window the board came from, `d` opens the task's changes in the diff page as `:FleetDiff` does, or the unified diff in a terminal tab once the task is closed and takes no more review comments, `D` the side-by-side diffview, `t` always the unified diff, `b` bumps its worker, `f` opens the note and runs `:FleetFollowUp`, `c` runs `:FleetClear` on the task, `X` runs `:FleetAbandon`, `a` toggles archived tasks, `r` refreshes and `q` closes.
- **Which fleet:** with no name, the board uses the fleet of the note in the current buffer, or of the current tmux session. Names complete from `fleet ls`.
- **Refreshing:** it redraws when a note of that fleet is saved, and every five seconds while it's visible, because seat states live in tmux and change without a file write.

`fleet/nvim/lua/fleet/note.lua` is the frontmatter reader that the tree, the board and `plugin/fleet.lua` share. It caches each file by size and modification time and counts todos the same way `hooks/task-progress` does. `fleet/nvim/lua/fleet/actions.lua` holds the diff and bump actions the commands and the board share.

### Reviewing progress

The notes folder is a git repo, and `fleet assign` commits it before each task starts. `git -C ~/agents/<fleet> diff` shows everything agents have written in the notes since the last assignment.

Worker code lives on each worker's branch. A worker keeps its branch across tasks, so the branch holds every task that worker has done. The note's Base and End fields mark one task's part of it: `fleet assign` records Base, and `fleet clear` records End.

- `fleet diff csv-export` shows task csv-export's changes. While csv-export is still its seat's current task, the diff runs in the worktree from Base, so it includes edits the worker hasn't committed. Untracked new files don't show until the worker commits them. After `fleet clear`, it is `Base..End`, so later tasks on the same branch stay out of it. Other arguments go to `git diff`, such as `fleet diff csv-export --stat`.
- `fleet diff w2` shows worker w2's whole branch: everything since it left the default branch, through its working tree, so uncommitted edits show too. The default branch is `origin`'s HEAD when the repo has one, else `main` or `master`. Run in a worker's own pane, `fleet diff` with no argument shows that worker's branch. A task note named like a seat wins, so a task can be called `w2`.
- `:FleetDiff` in nvim, or `<Leader>d`, opens the task's changes in prose's diff page in the browser; see [review comments](#review-comments). `:FleetDiff!` opens them side by side in [diffview.nvim](https://github.com/sindrets/diffview.nvim), one tab with a file list. `:FleetDiffTerm`, or `<Leader>D`, runs `fleet diff` in a terminal in a new tab, so the diff is unified and git's pager renders it. With delta as the pager, it has syntax colors and `n`/`N` jump between files. Quitting the pager closes the tab. Each takes a task id or a seat: `:FleetDiffTerm csv-export` shows the task, and `:FleetDiffTerm w2` and `:FleetDiff! w2` the branch, while the page shows the task a seat holds. With no argument, each uses the current note's task, or the worker the current file belongs to. Task ids and seats complete.
- Worktrees share the repo's git database, so `git log` and `git diff` see every worker branch from any checkout.

### Review comments

Comments on a task's code go into its note as todos, so the worker gets them through the same machinery as any other work:

1. Open the changes with `:FleetDiff! <task>`, or open a file in the worker's worktree.
2. On a line, or a visual selection, run `:FleetComment <text>` or press `\m` and type the comment. It appends a todo after the last item under `## Todo`:

   ```md
   - [ ] Review src/auth.ts:42 `if (token == null) return`: use the shared guard
   ```

   The quoted line lets the worker find the code after its edits move it. A comment from the old side of the diff, a revision buffer, adds `at <sha>`.
3. Run `:FleetBump`, or press `\b`, when the batch is ready. It bumps the worker once, so the worker reads all the comments in one turn.

The worker skill tells the worker to make each change, check the item, and add a nested `- reply:` line when the fix needs explaining. The Stop hook and `fleet report done` treat review items as todos, and the board counts them.

In the browser, `fleet review <task>` or `:FleetDiff` opens the same changes in [prose's diff page](../prose/README.md#diff-reviews). A comment there becomes the same todo, through `fleet comment`, and "Send review" runs `fleet bump`. The page shows each todo's thread: done once the worker checks it, with each indented `- reply:` line under the todo as the worker's reply. `fleet review` also takes a seat, for the task it holds.

`fleet comment <task> <path>:<line>[-<end>] [--at <sha>] [--quote <text>] <comment>` writes one todo from the shell and prints it. `--at` marks a line on the old side, read at the base commit, and `--quote` is the line's text, shortened as `:FleetComment` shortens it.

The task has to still be open: in `tasks/`, with no `end:`. Once `fleet clear` has closed it, `:FleetComment` refuses and points at `:FleetFollowUp`. The orchestrator clears a seat soon after `done`, so review before that, or put the comments in a follow-up. `:FleetComment` finds the task from the `:FleetDiff!` tab, or from the seat whose worktree holds the file, through tmux. It writes the note on disk, so an open copy of the note must have no unsaved changes.

### Uncommitted work at the close

A worker's worktree is reused for its next task, so files left uncommitted there would be lost to the next assign or to whoever cleans the worktree. When `fleet clear` or `fleet abandon` closes a task whose worktree has uncommitted changes, fleet:

1. commits them, tracked edits and untracked files that aren't gitignored, to `refs/fleet/<fleet>/<id>`, on top of the task's End. It builds the commit in a temporary index, so the worker's branch doesn't move. The ref sits outside `refs/heads`, so `git push --all` and branch lists skip it, and git keeps the commit from garbage collection.
2. leaves in place any top-level untracked folder with more than 100 files, such as an unignored `node_modules`, and names it in the Log. It refuses the close when the files to save come to more than 50 MB.
3. records `wip: refs/fleet/<fleet>/<id> <sha>` in the note's frontmatter and a Log line listing the files, then resets the worktree to its last commit.

`git show <sha>:<path>` reads a saved file, and `git checkout <sha> -- <path>` restores one. `fleet pair` on the task applies the saved work to its checkout as uncommitted changes. `fleet clean` leaves the refs, which are part of the record. `git for-each-ref refs/fleet/<fleet>` lists them, and `git update-ref -d <ref>` drops one.

Output meant for you to read or publish, not to merge, belongs in `artifacts/<id>/` in the notes folder from the start. The orchestrator and worker skills say so.

A task assigned before fleet recorded Base has none, and `fleet diff` says so. While a task is open, it has no End, and `fleet diff` shows it through the worktree's current state.

### Reports

A worker reports on its task with `fleet report <id> <phase> "<one line>"`, where the phase is `progress`, `review`, `done`, `blocked` or `error`. fleet:

1. refuses unless the calling pane is the task's worker, refuses `review` and `done` while the note has unchecked todos, and refuses `done` while a question is open or, with `approve: yes`, until `Approve:` is answered
2. writes the phase to the note's `status:` field and appends a dated line to a `## Log` section at the end of the note
3. sends `Report: <id> <phase>: <text>` to the orchestrator, whose skill says what to do for each phase

`fleet status` shows each seat's latest report in its REPORT column. Workers may run `fleet report` without prompting.

### Notices

A worker's session reports to fleet through `fleet signal`, and fleet tells the orchestrator about what the worker can't report itself, in the same message format as a report, with `Notice:` in place of `Report:`:

- **Stalled:** the `Stop` hook marks the seat `stalled`, as in "The todo check".
- **Session ended:** the `SessionEnd` hook (`hooks/session-end`) runs `fleet signal end` while the seat still holds a task, such as when Claude Code exits or crashes, or someone types `/clear` in the pane. The notice names the hook's `reason`.

`fleet clear` drops the task before it types `/clear`, `fleet restart` marks the seat `restarting`, and `fleet kill` sets `@fleet_stopping` on the session, so none of them sends a notice. A notice that can't be delivered, because the orchestrator's session can't take messages, is dropped. `fleet status` still shows the seat's state.

### Recovering a seat

- **`fleet restart <seat>`** relaunches the seat's `claude` command. A seat on a task keeps it: once the new session records its socket, fleet sends it `Task <id>: your session restarted`, and the worker carries on from the note's Todo and Log. The note's `base:` and `end:` stay as they were, so `fleet diff <id>` still covers the whole task. fleet waits up to a minute for the socket.
- **`fleet abandon <seat>`** closes the seat's task from any state, such as `stalled`, `question`, `waiting`, or a session that ended. It records `end:` at the worktree's HEAD, `closed:` and `status: abandoned`, logs a line, and drops the task. A live session gets Escape and `/clear`. A dead one stays down until `fleet restart`. Uncommitted work stays in the worktree, and the next task's diff starts from the recorded end. `fleet archive` takes an abandoned note whatever its `ship:` says.

### Concurrent commands

The orchestrator may run several `fleet` commands at once, such as assigns as parallel tool calls. Every command that commits the notes repo takes a lock first, a `fleet.lock` folder inside the repo's `.git`, so they don't collide on git's own lock. If a command dies holding it, the next one waits ten seconds and then names the folder to remove.

### Messaging between seats

fleet sends every task message, `assign`, `bump`, `answer` and `report`, to the receiving seat's Claude Code [inbox socket](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket), the same channel cross-session messaging uses. Claude Code exports each session's socket path to hooks as `CLAUDE_CODE_MESSAGING_SOCKET`, and the `SessionStart` hook `hooks/register` records it on the seat's pane as `@agent_socket`. It runs again after `/clear` and on restart. A message to an idle session starts a turn there, and a busy session reads it between tool calls.

Each message's first line names its sender and the skill that handles it:

```
From fleet, sent by the orchestrator shop-orch (handle per /fleet:worker skill):
Task pay-1022-retry-queue: read ~/agents/shop/tasks/pay-1022-retry-queue.md
```

The sender is the seat of the calling pane, or `the user` from any other shell. `settings.json` sets [`crossSessionInbound`](https://code.claude.com/docs/en/settings-reference#crosssessioninbound) to `accept`, so no seat holds these messages for approval. Seats can still message each other directly with `SendMessage`, but the skills route task traffic through fleet, so it lands in the notes.

A seat started before fleet recorded sockets has no `@agent_socket`, and fleet refuses to message it until `fleet restart` relaunches it. `fleet assign` checks for the socket before it changes anything.

### Other agents

A fleet's seats run Claude Code by default, or opencode with `fleet new --agent opencode`. The state folder's `agent` file records the choice, and every command reads it. Each agent is one module, `src/agent/claude.ts` or `src/agent/opencode.ts`, and `src/agent/agent.ts` lists what a module does for fleet:

- **Launch:** check the fleet's settings, render what each role runs with, and return each role's launch command, and add a repo to a launch line for `fleet repo add`.
- **Worktrees:** create a seat's worktree and return its branch.
- **Messages:** the header line, whether a session can take a message, and delivery.
- **Keys:** reset a session's context, as `/clear` does, and interrupt its turn.
- **Pairing:** the pair pane's launch command and environment.
- **Startup:** anything the agent needs beside its seats once they launch.

Everything else, tasks, notes, git, tmux and seat state, is fleet's own. A session tells fleet about itself with `fleet signal`, the same for any agent:

- `fleet signal start [--socket <path>]`: the session started, after a launch, a restart or a reset, and the socket is where fleet delivers to it. The seat shows `idle`.
- `fleet signal busy` and `fleet signal waiting`: set the seat's state.
- `fleet signal stop [--again]`: the agent ended a turn. fleet runs "The todo check" and prints what to tell an agent that still has todos. `--again` marks a stop straight after one fleet answered, which stalls the seat.
- `fleet signal end [--reason <text>]`: the session ended. See "Notices".

Each takes `--pane <id>`, the seat's pane, and defaults to `$TMUX_PANE`, so Claude Code's hooks call it from the seat and a watcher outside the pane can call it for an agent with no hooks. A pane in no fleet is left alone.

### opencode fleets

opencode 2 keeps every session in one server, its background service, and its interfaces are clients of that server. So fleet drives an opencode seat through the server's HTTP API, by a session id fleet picks:

- **Launch:** each seat pane runs `fleet opencode launch <role> <seat>`. It creates a session `ses-fleet-<seat>-<time>` in the pane's folder, with the role's permission rules and model, and gives the session's shell commands the pane's environment, `TMUX_PANE` among it, so `fleet report` finds the seat. The seat's prompt and its role's skill become the session's instructions. It records the id on the pane as `@agent_session`, runs `fleet signal start`, and runs `opencode --session <id>` in the pane. When the interface exits, it runs `fleet signal end`.
- **Messages:** a queued prompt, which waits while the session works. The header names the skill in the session's instructions in place of `/fleet:<skill>`.
- **State:** `fleet opencode watch` runs in a fourth window, `watch`. It follows the server's event stream and reports each seat with the same logic as `fleet signal`: a turn that starts makes the seat `busy`, a permission request `waiting`, and a turn that ends is a stop. When the todo check answers a stop, the answer goes to the session as a queued prompt. A stop while the session waits on work it started in the background is a wait, as for Claude Code: a subagent started with `background` runs as a child session, found by its `parentID` while it is in `session.active`, and a background shell command is listed among its folder's running shells with the session's id. The stream drops events while it is down, so on each connection the watcher reads which sessions are running or waiting.
- **Reset and interrupt:** `fleet clear` and `fleet abandon` relaunch the pane on a new session, and `fleet interrupt` stops the session's turn through the API.
- **Permissions:** every seat may edit the notes, a worker may run `fleet report`, and the orchestrator its seat commands. `--worker-mode auto`, the default, adds a rule approving everything else a worker asks for, as opencode's `--auto` does. `--worker-mode ask` leaves opencode's default, which asks.
- **Models:** `--orch-model` and `--worker-model` take opencode's `provider/model` or `provider/model#variant`. An effort becomes the model's variant.
- **Worktrees:** opencode has no worktree hook, so fleet adds a plain worktree on `worktree-<fleet>-w<n>`.

fleet uses opencode's background service, from `~/.local/state/opencode/service.json`, and starts it when it isn't running. `FLEET_OPENCODE_URL` and `FLEET_OPENCODE_PASSWORD` name another server.

### Pane titles

A worker's pane title is its session name plus its current task, such as `shop-w2: pay-1022-retry-queue`. `fleet assign` sets it, and `fleet clear` and `fleet restart` set it back to the session name.

### Program status in the terminal

fleet sends each seat's state to the terminal as an OSC 7501 [program status](https://www.superlogical.com/rex/docs/build/program-status) report. A terminal that shows these, such as Rex, marks a fleet whose worker is blocked or done, in its session picker and on unfocused tabs. Other terminals ignore the sequence. The orchestrator's record is `<fleet>` and each worker's is `<fleet>/<seat>`, so workers nest under their fleet. Each report has `app=fleet` and the title `<fleet> <seat>`.

| Seat | Report |
|---|---|
| `busy` | `working`, with the share of checked todos as `progress` |
| `restarting` | `working` |
| `waiting` | `blocked`, `kind=permission` |
| `question`, or an open question in the note | `blocked`, `kind=question`, with the first open question as `msg` |
| `stalled` | `blocked`, with the count of unchecked todos |
| `idle`, note `status: done` | `done` |
| `idle`, note `status: review` | `blocked`, `kind=question` |
| `idle`, note `status: error` | `error` |
| `idle`, otherwise | `idle` |
| no state, holding a task | `error`: the session ended with the task open |
| no state, no task | the record is cleared |

A change to a seat's state or to the task it holds sends that seat's report. `hooks/agent-state` sends one only when the state changes, and in the background, so tool calls don't wait on fleet. `fleet kill` clears the fleet's records.

tmux drops OSC sequences it doesn't know when a pane prints them. So fleet writes each report to the tty of every client attached to the tmux server, in one write. A client attached to any session sees every fleet's records, and several terminal tabs on one tmux server each show them. A client that attaches to the fleet's session gets the current records from the session's `client-attached` hook, which runs `fleet program-status`. A client that attaches to another session gets them at the next change. Records stay in a terminal after its client detaches, until the next report clears or replaces them.

Claude Code refuses rapid bursts of messages to one session. fleet sends one message per command, and the skills route task traffic through those commands.

## Commands

| Command | Effect |
| --- | --- |
| `fleet new [name] [dir] [flags]` | start a fleet and attach, or attach if it exists. A fleet started again gives each worker back its open task. The flags are under Configuration. |
| `fleet attach [name]` | attach, or switch client when already inside tmux |
| `fleet ls` | list running fleets, stopped fleets `fleet clean` hasn't removed, and notes folders with no fleet left (state `notes`), with each one's repo, notes folder and worktree count |
| `fleet archive [--dry-run]` | move closed task notes nothing open needs into `tasks/archive/`, and finished backlog items and retired decisions into `archive/` |
| `fleet migrate [--dry-run]` | convert a fleet's old-format notes to frontmatter and commit |
| `fleet kill [name]` | kill the tmux session, by default the fleet that owns the calling pane. Worktrees and notes stay on disk. |
| `fleet clean <name> [--branches]` | remove a stopped fleet's worker and pair worktrees, and its state. `--branches` also deletes their branches that are merged. |
| `fleet status` | each seat's state, task and todo progress |
| `fleet task <id> [--repo <path>] [--from <id>] [--start <ref>] [--branch <name>] <title>` | create a task note and print its path. `--from` starts a follow-up to a closed task. `--start` and `--branch` give the task a branch of its own. |
| `fleet assign [--no-sync] [<seat>] <id>` | bring an idle worker's branch up to date with the default branch, then point it at a task note. With no seat, it picks the worker of the task the note follows when that worker is free, and otherwise the lowest-numbered free worker. |
| `fleet clear <seat>` | save any uncommitted work to `refs/fleet/<fleet>/<id>`, type `/clear` into an idle seat and drop its task; refuses while the task has an open question |
| `fleet interrupt <seat>` | send Escape |
| `fleet restart <seat>` | kill the seat's process and relaunch its `claude` command; a seat on a task keeps it |
| `fleet abandon <seat>` | close the seat's task from any state and clear the seat |
| `fleet rename <seat> <title>` | change the pane title |
| `fleet path <seat>` | print a worker's worktree path |
| `fleet answer <id>` | tell a worker waiting on a question that the task's questions are answered |
| `fleet report <id> <phase> <text>` | a worker's report on its task: `progress`, `review`, `done`, `blocked` or `error` |
| `fleet signal <start\|busy\|waiting\|stop\|end> [--pane <id>] [--socket <path>] [--again] [--reason <text>]` | a seat's session reports on itself, from its hooks or a watcher. See "Other agents". |
| `fleet bump <id>` | tell the worker still on the task that its note has new work. An open task that no seat holds goes back to the seat its note names. |
| `fleet diff [--rev] [<id> \| <seat>] [git diff args]` | show one task's changes, or a worker's whole branch. With neither, in a worker's pane, its branch. `--rev` prints the folder and revision `:FleetDiff!` uses. |
| `fleet comment <id> <path>:<line>[-<end>] [--at <sha>] [--quote <text>] <comment>` | add a review comment to an open task's note as a todo, and print the line. See "Review comments". |
| `fleet review <id \| seat> [--no-open] [--port N]` | open the task's changes in prose's diff page, whose comments go to the note. See "Review comments". |
| `fleet repo [add <path>]` | list the fleet's repos, or record another one tasks may work in |
| `fleet pair [<task id \| seat>] [--branch <ref> \| --dir <path> \| --pr [<ref>]]` | open a window with nvim and an interactive claude: in a task's checkout at its note's state, or on a branch, an existing folder, or a pull or merge request's branch, with or without a task |
| `fleet shell <seat> [cmd]` | open window `<seat>-shell` in a worker's worktree, running `cmd` or a shell |
| `fleet program-status [--pane <id>] [--tty <tty>]` | send every seat's program status report, or one pane's, to every client or to one tty. See "Program status in the terminal". |

Seat commands act on the fleet that owns the calling pane, or on the fleet named with `-s <fleet>` placed before the command, such as `fleet -s demo status`.

## Configuration

`fleet new` takes each per-fleet setting as a flag or an environment variable. A flag wins when both are given, and either form is checked the same way. Flags go anywhere after `new`, as `--flag value` or `--flag=value`.

| Flag | Variable | Default | Sets |
| --- | --- | --- | --- |
| `--agent A` | `FLEET_AGENT` | `claude` | the agent every seat runs: `claude` or `opencode`; see "opencode fleets" |
| `--workers N` | `FLEET_WORKERS` | `6` | the number of worker seats, a whole number from 1 |
| `--worker-mode M` | `FLEET_WORKER_MODE` | `auto` | workers' `--permission-mode`: `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk` or `plan`; for opencode, `auto` or `ask` |
| `--orch-model M` | `FLEET_ORCH_MODEL` | unset | the orchestrator's `--model` |
| `--worker-model M` | `FLEET_WORKER_MODEL` | unset | workers' `--model` |
| `--orch-effort E` | `FLEET_ORCH_EFFORT` | unset | the orchestrator's `--effort`: `low`, `medium`, `high`, `xhigh` or `max` |
| `--worker-effort E` | `FLEET_WORKER_EFFORT` | unset | workers' `--effort` |
| `--repo PATH`, repeatable | none | none | another repo the fleet's tasks may work in; see "Tasks in more than one repo" |
| | `FLEET_HOME` | `~/agents` | the notes root |
| | `CLAUDE_CONFIG_DIR` | unset | the config folder every seat's `claude` runs with |

### Models and effort

Unset, every seat uses its config folder's default model: `ANTHROPIC_MODEL` if that is set, otherwise the `model` setting. The four model and effort settings above set the orchestrator and the workers separately. The orchestrator plans and reviews, and the workers carry out narrower tasks, so a strong model for one seat and a cheaper one for the rest is a common split:

```sh
fleet new demo --orch-model opus --worker-model sonnet --worker-effort medium
# the same, with variables
FLEET_ORCH_MODEL=opus FLEET_WORKER_MODEL=sonnet FLEET_WORKER_EFFORT=medium fleet new demo
```

An alias such as `opus` or `sonnet` resolves through the config folder's `ANTHROPIC_DEFAULT_OPUS_MODEL` and `ANTHROPIC_DEFAULT_SONNET_MODEL` when they are set, so the same command works under any config folder. A full model id works too. The flags are part of each seat's launch line, so `fleet restart` keeps them. `/model` in a seat's pane changes that session only, until it restarts.

### Claude config folder

When `CLAUDE_CONFIG_DIR` is set for `fleet new`, every seat's launch line starts with `CLAUDE_CONFIG_DIR=<dir>`. `fleet restart` reuses the pane's launch line, so a restarted seat keeps the folder. An alias makes a second config folder one command:

```sh
alias fleet-work="CLAUDE_CONFIG_DIR=~/work/.claude fleet"
fleet-work new demo
```

All seats in a fleet use one config folder. `ListAgents` in a session lists only sessions under its own config folder, so a seat on a different folder could not message the rest of the fleet. Claude Code's docs don't state this. It is what `ListAgents` showed on this machine, which had sessions running under two config folders.

Fleet's `--settings` file adds to the config folder's own settings. If that folder's settings set `crossSessionInbound` to `refuse` or block auto mode, seats don't receive fleet's messages or workers can't run unattended. Check them before the first run.

## Permissions and typed input

- **Messages:** task messages arrive over the inbox socket, and Claude Code treats a message from another session as never counting as your approval. It cannot answer a permission prompt ([how a session treats an incoming message](https://code.claude.com/docs/en/cross-session-messaging#how-a-session-treats-an-incoming-message)).
- **Typed input:** `fleet` still types three things into panes with `tmux send-keys`: the launch line, `/clear` and Escape. Commands sent over the socket arrive as plain text and don't run, so `/clear` has to be typed. Claude Code treats typed input as yours, so `clear` and `interrupt` send only that fixed text, and `clear` acts only on an `idle` seat. Task ids must be letters, digits, `-` and `_`.
- **Orchestrator allow rules:** its settings allow `fleet status`, `task`, `assign`, `clear`, `interrupt`, `rename`, `path`, `diff`, `answer`, `bump` and `archive`. Workers' settings allow `fleet report`. `fleet new`, `kill`, `restart`, `abandon`, `clean`, `shell` and `pair` still prompt you, so the orchestrator can't open windows on its own. See [permissions](https://code.claude.com/docs/en/permissions).
- **Workers:** each worker runs in auto mode, so Claude Code's classifier approves routine actions and you review work through notes and branches.
- **Notes:** every seat may edit files under the fleet's notes folder through an `Edit` allow rule.

## Files

```
bin/fleet                 the command: runs src/main.ts with deno.jsonc and its permission flags
src/main.ts               argument parsing, usage and dispatch
src/fleet.ts              a fleet's session, seats, worktrees, notes lock and message posting
src/signal.ts             fleet signal: a session's start, state, stop and end, and the notices they send
src/status.ts             OSC 7501 program status reports of seat states, written to tmux clients' ttys
src/agent/agent.ts        what fleet needs from the agent its seats run
src/agent/opencode.ts     opencode: sessions through its server's API, fleet opencode launch and watch
src/agent/claude.ts       Claude Code: launch lines and settings, folder trust, worktree creation with
                          WorktreeCreate hooks, socket delivery, /clear, and the pair launch line
src/note.ts               task note frontmatter, sections, migration and lookup by id
src/run.ts                subprocess and file helpers
src/cmd/                  lifecycle.ts (new, attach, ls, kill, clean), seat.ts (tasks and seat
                          commands), diff.ts (diff and branch sync), archive.ts (archive,
                          relink and migrate), pair.ts (pair), review.ts (comment and
                          review)
deno.jsonc, deno.lock     import map and locked dependency versions
prompts/orchestrator.md   orchestrator identity, appended to Claude Code's system prompt
prompts/worker.md         worker identity, appended to Claude Code's system prompt
plugin/                   the fleet plugin: skills/orchestrator, skills/worker and skills/pair
templates/task.md         task note template
templates/brief.md, backlog.md, decisions.md, knowledge/index.md
                          fleet-level files fleet new creates in a notes folder
guidance/default.md       default working rules linked from each note
settings.json             crossSessionInbound and hooks, with {{ROOT}} for this folder
hooks/agent-state         busy and waiting: sets @agent_state on the calling pane, quicker than fleet,
                          and on a change sends the seat's program status report
hooks/register            SessionStart hook: fleet signal start with the session's inbox socket
hooks/session-end         SessionEnd hook: fleet signal end with Claude Code's reason
hooks/todo-check          Stop hook: fleet signal stop, and blocks the stop with fleet's answer
hooks/task-progress       counts done todos, total todos and open questions
nvim/plugin/fleet.lua     :FleetDiff, :FleetDiffTerm, :FleetBump, :FleetFollowUp, :FleetAssign, :FleetClear, :FleetAbandon, :FleetComment, :FleetPair, :FleetShell, :FleetBoard and the save hook, linked into ~/.config/nvim/plugin
nvim/lua/fleet/           note.lua (frontmatter reader), tree.lua (nvim-tree decorator and
                          cursor details), board.lua (:FleetBoard), review.lua
                          (:FleetComment) and actions.lua,
                          linked as ~/.config/nvim/lua/fleet
test/run                  end-to-end tests, see "Tests"
test/claude-stub          the claude the tests' seats run
test/opencode-run         end-to-end tests for an opencode fleet, on a private opencode server
test/fake-model.ts        the scripted model test/opencode-run's opencode uses
```

`bin/fleet` resolves its own folder through the `~/.local/bin/fleet` symlink. Deno resolves `src/main.ts`'s relative imports, and its `deno.jsonc`, from the path it is given, so a bare symlink to `src/main.ts` fails with `Module not found` for the modules beside it. fleet posts to inbox sockets through `lib/claude/session.ts` at the dotfiles root, which prose uses too.

Run state lives outside this folder:

- `~/.local/state/fleet/<fleet>/`: rendered prompts and settings, and the repo root. `XDG_STATE_HOME` moves it. Seats read these files at every launch, including `fleet restart`, so they don't go in `$TMPDIR`, where macOS deletes files nobody has opened for a few days.
- `$FLEET_HOME/<fleet>/`: the notes folder, a git repo. See "The notes folder" above.
- `<repo>/.claude/worktrees/<fleet>-w<n>/`: worker checkouts, whose branches the state folder's `branches` file records

### Cleaning up

`fleet kill` stops the tmux session and leaves everything on disk, so a stuck fleet can be killed without losing work. `fleet clean <name>` removes what a stopped fleet left behind:

1. It refuses while a tmux session with that name exists.
2. It runs `git worktree remove` on each worker worktree. Git refuses a worktree with uncommitted or untracked changes, and `clean` keeps it and reports it.
3. With `--branches`, it runs `git branch -d` on the branch of each removed worktree. Git refuses a branch that is not merged, so unmerged commits stay on their branch.
4. It deletes `~/.local/state/fleet/<fleet>/`, unless it kept a worktree. The recorded repo root lets a rerun find the kept worktrees.

`fleet ls` shows what is left to clean. A stopped fleet stays in the list until `fleet clean` removes its state folder. The WORKTREES column counts the worker worktrees still in the repo:

```
FLEET                STATE    WORKTREES REPO                                     NOTES
api                  running  6         ~/code/api                               ~/agents/api
docs                 stopped  2         ~/code/docs                              ~/agents/docs
```

A fleet started before fleet kept a repo record shows `-` for its repo and worktrees, and `fleet clean` can't find its worktrees. Remove them with `git worktree remove`.

`clean` never touches the notes folder. It is the task record and a git repo of its own, so archive or delete it yourself.

## Tests

`test/run` starts a fleet with two workers on its own tmux server, `tmux -L fleet-test-<pid>`, in a scratch repo, notes folder and state folder, then runs every command and hook against it. It never touches a running fleet or your notes. A run takes about 10 seconds and removes everything it made. `test/run -k` keeps the scratch folder and tmux server and prints how to attach.

Each seat runs `test/claude-stub` in place of `claude`. The stub does what fleet relies on a seat doing:

- It binds an inbox socket and runs the real `register` hook, as `SessionStart` would, and again after a typed `/clear`.
- It records each socket message and each typed line, which the tests read back.

The stub never runs `Stop` or `SessionEnd` hooks, so the tests call `hooks/todo-check` and `hooks/session-end` themselves, with the input Claude Code sends. What the tests can't cover is Claude Code itself: the inbox message format, which hook events fire when, and how a model follows the skills.

`test/opencode-run` starts an opencode fleet with one worker against a private `opencode serve` on an unused port, with opencode's config, data, state and `HOME` in a scratch folder, and `test/fake-model.ts` as its only model. The model answers from a script, such as `RUN: <command>` for a shell tool call, so the tests run real opencode with no credentials or cost, and never touch your opencode service. It covers launch, permissions, instructions, delivery, the watcher's todo check and stall, `fleet report` from a session's shell, clear, interrupt, restart and kill. It skips when opencode 2 isn't on `PATH`.

## Limits

These have run only against a stub `claude`, not a live Claude Code session:

- The `Edit(//absolute/path/**)` rule form for the notes folder.
- The `stop_hook_active` input field and the `{"decision": "block"}` output in `hooks/todo-check`.
- Six worktrees created at once. `git` may contend on its locks, and each new worktree may show a workspace trust prompt.

Other behavior to plan around:

- Claude Code records an appended system prompt when a session starts, so editing `prompts/` affects new seats only. Those files hold only each seat's identity. The protocol is in the skills, which running seats re-read.
- A seat whose `SessionStart` hook never ran stays out of `idle`, and `fleet assign` refuses it. `fleet restart` relaunches it.
- Every message between seats counts toward usage like a prompt you type.

## Related Claude Code features

- [Agent teams](https://code.claude.com/docs/en/agent-teams): a lead session spawns teammates that share a task list, with a tmux split-pane display mode. Teammates are spawned by the lead and talk through team mailboxes. `fleet` instead uses a fixed set of named sessions and plain cross-session messaging.
- [Subagents](https://code.claude.com/docs/en/sub-agents): agents that run inside one session. You can't steer them in their own pane the way you can a seat.
- [Background agents](https://code.claude.com/docs/en/agent-view): sessions started with `claude --bg` and listed by `claude agents`.
