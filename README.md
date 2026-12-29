# openspec-runner

Takes one OpenSpec change from open tasks to reviewed commits, with pi agents
that run in `hc` (herdr-core) terminals. The steps are:

1. **Implement.** One pi implementer applies the change with the
   `openspec-apply-change` skill. While tasks stay open and each turn ticks
   more, the runner sends "continue" (`--max-continues`).
2. **Commit.** If work is left uncommitted, a committer commits it. The
   runner reads the commits from git. No commits stops the run.
3. **Review.** A standards reviewer and a spec reviewer run in parallel and
   write JSON verdict files. A summarizer merges them into one report.
4. **Gate.** The runner approves only when both verdicts are `approve`, every
   task is ticked in `tasks.md`, and the spec reviewer marks each task met.
5. **Fix.** If not approved, the implementer (same session) gets the change
   requests, then only the failing axes review again, up to `--max-rounds`.

Each worker is an interactive pi in its own hc terminal, so you can watch or
step in at any time: `hc attach <change>-impl` (ctrl+\ detaches).

## Requirements

The runner calls these programs, so each must be on your `PATH`:

- Node.js 18.11 or later (the runner uses `util.parseArgs` with default values)
- `hc` (herdr-core), which runs each worker in its own terminal
- `pi`, the coding agent that each worker runs, set up with your model
  provider and with the `openspec-apply-change` skill
- `openspec`, which reports the state and the tasks of the change
- `git`

## Set up

Clone this repository to any directory. Prompts written for this runner
conventionally expect it at `~/.config/herdr-core/openspec-runner`.

Then make your profiles file:

```sh
cd <clone>
cp profiles.example.json profiles.json
```

In `profiles.json`, replace `your-provider` and each `your-model` with a
provider and models that your pi knows. Git ignores this file. To use a file
in another place, pass `--profiles <file>`.

## Run it

`<clone>` is the directory that holds `runner.mjs`.

```sh
cd <repo>
node <clone>/runner.mjs --change <name> --dry-run   # check, start nothing
node <clone>/runner.mjs --change <name>             # profile "general"
node <clone>/runner.mjs --change <name> --profile small-task
```

A long run is best started in its own hc terminal:

```sh
hc run --bg --name osr "node <clone>/runner.mjs --change <name>"
hc wait osr; hc read osr
```

In an hc terminal, the workers are its children (`--parent`), so herdr nests
them under the runner. They outlive it (`--outlive-parent`): a stopped run
leaves them live to attach to. `hc kill` on the runner stops them.

Before it starts, the runner checks:
- the change exists and is not blocked
- the working tree has no uncommitted tracked changes
- no worker terminals from an earlier run are live
- pi has a trust decision for the repository, if it has project `.pi` files

Archiving is not part of the run. Do it inline after approval, with the
`openspec-archive-change` skill.

## When a worker needs you

- **A question:** the implementer writes it to `needs-input.md` and ends its
  turn. The runner prints it and waits. Answer in the implementer's session
  (`hc attach <change>-impl`). The question and the answer are kept as
  `decision-<n>.md` and given to the reviewers.
- **Stopped (exit 3):** the runner leaves the workers live and prints how to
  go on, for example `--change <name> --base <commit>` after you remove the
  workers with `--cleanup --change <name>`.

## Files

| Path | Holds |
|---|---|
| `runner.mjs` | The driver: preflight, hc calls, the loop |
| `lib.mjs`, `lib.test.mjs` | Pure helpers (profiles, names, gate, verdict checks) and their tests |
| `prompts.mjs` | The messages the runner sends to the workers |
| `roles/*.md` | Standing instructions per role (pi `--append-system-prompt`) |
| `profiles.example.json` | Template for `profiles.json` |
| `profiles.json` | Your model per role, per profile (not in git) |

Each run writes to `~/.local/state/openspec-runner/<repo>/<change>/<time>/`:
`log.txt`, `impl-r<N>.md`, `standards-r<N>.json`, `spec-r<N>.json`,
`spec-r<N>.gated.json`, `summary-r<N>.md`, `changes-r<N>.md`,
`decision-<n>.md`, `result.json`.

Exit codes: 0 approved, 1 not approved after the last round, 2 bad input or
setup, 3 stopped and a person must look.

## Design notes

- hc gives no typed replies, so workers write files and the runner checks them.
  An invalid verdict file gets one retry.
- No planner phase. The OpenSpec proposal, design and tasks are the plan.
- No scribe phase. The implementer ticks `tasks.md`.
- Time limits are per turn. At `--turn-minutes` the implementer gets a
  wrap-up message, and at 1.5 times that it is interrupted. There is no tool
  call cap.
- The workers start with your normal pi setup (extensions, AGENTS.md), with
  tools limited by `--tools`. The question tool is off: a pi dialog reports
  "working" to hc, so the runner could not see it.

## Tests

```sh
cd <clone>
node --test
```
