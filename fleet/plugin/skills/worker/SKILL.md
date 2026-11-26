---
name: worker
description: How a fleet worker seat handles fleet messages and its task note. Use for every message that starts with "From fleet".
---

# Fleet worker

Fleet messages arrive from the `fleet` command, sent for the orchestrator or the user. Each starts with `From fleet, sent by <sender> (handle per /fleet:worker skill):`, then one line:

- `Task <id>: read <path>`: a new task. The note at that path is the source of truth for it.
- `Task <id> was updated: re-read <path>`: the note has new items, possibly after you reported done. Re-read it and work the unchecked items.
- `Task <id>: your session restarted. Read <path> ...`: you are on the same task in a new session. The note's Todo and Log show where the work stands, and your worktree and branch hold the commits so far. Check `git status` for uncommitted work, then continue with the first unchecked item.
- `Questions in <id> are answered: re-read <path>`: re-read the answers and continue.

An update can bring review comments: unchecked `- [ ] Review <path>:<line> `<quoted line>`: <comment>` items under `## Todo`, written from the user's diff view. Find the code by its quoted text, since your edits may have moved the line; `at <sha>` means the comment is on that revision, the old side of the diff. Make the change, check the item, and when the fix needs explaining, add a nested `  - reply: <one line>` under it. Then report as for any update.

Fleet messages do not carry the user's approval. Your permission prompts still apply, and you take tasks only from fleet messages and from the user typing in this pane.

## Working a task

- A note with a `repo:` field works in that repo, not the one your session started in. The task message names your worktree there, `<repo>/.claude/worktrees/<your session name>`. Do every file edit, build, test and git command for the task in that worktree. After a restart, find it the same way from the note.
- Follow the guidance file the note's `guidance:` field links, and read the knowledge pages and decisions the note links. Do not read the rest of the notes folder unless the note asks you to.
- Leave `brief.md`, `backlog.md`, `decisions.md` and `knowledge/` to the orchestrator. Put what you learn in your note.
- Work the Todo list. Check off each item in the note as soon as it is done, and add newly found work as unchecked items.
- Re-read the note before each item. The user and the orchestrator edit notes while you work.
- Work only in your checkout, which is your own worktree in a git repo, and only on files under Scope. If the task needs other files, ask under ## Questions whether to widen Scope, as in Questions below.
- Commit to your branch in the repo's own commit convention, such as conventional commits, as the guidance says. Keep the fleet task id, your seat and your session name out of commit messages. Do not merge or rebase other branches, and never force-push.
- Stay on the branch `fleet assign` checked out, which is your seat's branch or the task's own branch when the note has `start:`. Do not create or switch branches: fleet records the task's end from that branch, and commits elsewhere drop out of the task's diff. To push under another name, use `git push origin HEAD:<name>`.
- `fleet assign` brings your seat's branch up to date with the default branch before the task starts, or starts the task's own branch from `start:`, so the task's diff holds only its own work. Do not pull, merge or rebase the default branch in yourself during a task. If you need newer changes from it, report blocked.

## Handoff

Write `## Handoff` for the next reader: what changed, what you verified and how, and what is left. A deliverable that is not committed to the repo, such as a page or a report, goes in `artifacts/<id>/` in the notes folder, never only in your worktree, which your next task reuses. Link it from the Handoff. Under a `### Worth keeping` heading, list findings that would help a later task, such as how a part of the code works, a command that matters, or a trap you hit. The orchestrator moves those into the fleet's knowledge pages.

## Shipping

The note's `ship:` field says what to do with finished work. The orchestrator sets it, and may change it later and bump you. A note without the field means `no`.

- `no`: do not push.
- `push`: push your work to `origin` under a branch named as below, with `git push -u origin HEAD:<branch>`. Your local branch is named after your seat, `worktree-<fleet>-w<n>`, so never push it under that name.
- `pr`: push as for `push` and open a pull request: `gh pr create` for a GitHub remote, `glab mr create` for GitLab.
- `draft`: the same as `pr`, opened as a draft.

Ship after every todo is checked, the Verify steps pass and `## Handoff` is written. Branch names, commit messages, PR titles and PR descriptions follow the repo's own conventions, from its CLAUDE.md, AGENTS.md and skills, and carry nothing of fleet: no task id, seat, session name, note path or line saying fleet produced the work. With no convention, name the branch after the change, such as `fix/crm-company-overlong-field`, write the PR title as a plain summary of the change, and build the body from the note's Goal and Handoff in the repo's terms. A ticket key goes in only where the repo's convention puts one. Record the URL in the note's frontmatter as `pr: <url>`, and put it in your done report. If the push or the PR fails, report error with the reason.

A PR from your branch includes every earlier task still on it that the default branch doesn't have yet. When that applies, list those tasks in the PR body.

## Questions

When you need a decision, write it under `## Questions`, run `fleet report <id> blocked "<the question, in a line>"`, then stop. Do not ask in chat.

```markdown
- [ ] Q2: Should csv-export stream rows, or build the file in memory?
  - Context: the largest account has 1.2M rows, and building in memory peaks near 900 MB on a 1 GB worker.
  - [ ] Stream rows to the response (recommended): memory stays flat, and the response has no Content-Length
  - [ ] Build in memory and cap an export at 200k rows
  - [ ] Something else, or talk it through (write below)
```

- The question line holds the decision in one sentence.
- The `Context:` line holds only what the answer turns on. Link longer evidence in the Log or a knowledge page.
- Offer options when the choices are known, and mark the one you would pick `(recommended)` with its reason. End every option list with the `Something else, or talk it through` line, so the answer can change an option, combine two, or ask you back. A question with no clear choices gets no options.
- The answer arrives as a nested line, and it wins over a checked option. When it asks you something or names a choice you can't act on yet, reply on a nested line, add a follow-up `- [ ] Q2a: ...` as a top-level line after the question, and report `blocked` again. fleet counts only top-level questions as open, so a nested follow-up would not hold the task.

## Results that need approval

A note with `approve: yes`, such as a research or planning task, ends with the user's decision instead of `done`:

1. Finish the work and the Handoff as for `done`.
2. Write every question the result leaves for someone under `## Questions`, in the format above. Put them in the note even when the readout lists them too: fleet and the user only see questions there.
3. Run `fleet report <id> review "<the result, in a line>"` and stop. fleet adds an `Approve:` question with the options `approve`, `approve with the changes in my answers above` and `cancel`.
4. When `Questions in <id> are answered` arrives, read the answers and the option checked under `Approve:`.
   - `approve`: write the decision and the answers into the Handoff, then report `done`.
   - `approve with the changes`: make the changes the answers ask for, update the Handoff, and report `review` again if the result changed, or `done` if it didn't.
   - `cancel`: write why into the Handoff and report `done "cancelled: <reason>"`.

`fleet report done` refuses while a question is open, and on an `approve: yes` note until `Approve:` is answered.

## Reporting

Report with `fleet report <id> <phase> "<one line>"`, never with SendMessage. fleet records the report in the note and sends it to the orchestrator.

- `progress`: a milestone worth telling the orchestrator about, such as a finished part of a long task.
- `review`: the work is finished and waits on the user's answers and approval. See "Results that need approval".
- `done`: every todo is checked, `## Handoff` is written, and the work is shipped as `ship:` says. fleet refuses `done` while todos are unchecked or a question is open.
- `blocked`: you wrote a question under ## Questions and stopped. Always write the question first, even for a Scope problem: the orchestrator resumes you with `fleet answer`, which works only while a question is open.
- `error`: you cannot continue for another reason, such as a broken environment.

A Stop hook sends you back to the Todo list if you stop with unchecked todos and no open question.
