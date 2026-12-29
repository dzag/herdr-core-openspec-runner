#!/usr/bin/env node
// openspec-runner: takes one OpenSpec change through implement → commit → two
// parallel reviewers → summary → fix → re-review, with pi agents in hc
// (herdr-core) terminals.
//
// The runner decides, not a model. It reads task progress from
// `openspec instructions apply --json`, the commits from git, and the
// reviewers' verdict files. It approves only when both axes approve and every
// task passes the checklist gate (lib.mjs enforceChecklist). Each worker is an
// interactive pi in its own hc terminal, so a person can `hc attach <name>`.
//
// Usage: node runner.mjs --help. More in README.md.

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  ROLES,
  bullets,
  checklistBlock,
  checklistFromTasks,
  enforceChecklist,
  axisErrors,
  newStatusLines,
  piArgv,
  resolveProfile,
  savedTrust,
  workerNames,
} from "./lib.mjs";
import * as P from "./prompts.mjs";

const USAGE = `Usage: runner.mjs --change <name> [options]
       runner.mjs --cleanup --change <name>

Options:
  --change <name>       OpenSpec change to apply (required)
  --profile <id>        model profile in profiles.json (default: its "default")
  --profiles <file>     use another profiles file
  --cwd <dir>           the repository (default: the current directory)
  --base <commit>       review range start, to go on with an earlier run;
                        needed when every task is ticked already
  --max-rounds <n>      fix and re-review rounds (default 3)
  --max-continues <n>   extra implementer turns while tasks stay open and
                        each turn ticks more (default 5)
  --turn-minutes <n>    implementer turn length before the wrap-up message;
                        interrupted at 1.5 times this (default 30)
  --approve             trust the repository's .pi files for this run only
                        (pi --approve), when pi has no trust decision for it
  --keep                keep the worker terminals after an approved run
  --dry-run             check the setup and print the worker commands only
  --cleanup             kill and remove the worker terminals of --change
  -h, --help

Exit codes: 0 approved, 1 not approved after the last round,
2 bad input or setup, 3 stopped: a person must look.`;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60_000;
const CHECK_IN_S = 60;
const exec = promisify(execFile);

/** Exit 2: bad input or setup, found before any worker starts. */
class SetupError extends Error {}
/** Exit 3: the run stopped and a person must look. */
class RunFailure extends Error {}

// hc reads HC_TERMINAL_ID to find the caller. The runner's hc calls leave it
// out, so its messages carry no <hc> reply tags: workers report through files.
// When the runner runs in an hc terminal, workers still nest under it through
// an explicit --parent, and --outlive-parent keeps them live after the runner
// exits, so a person can attach to a stopped run.
const RUNNER_TERMINAL = process.env.HC_TERMINAL_ID;
const HC_ENV = { ...process.env };
delete HC_ENV.HC_TERMINAL_ID;

let logFile;
function log(message) {
  const line = `[osr ${new Date().toTimeString().slice(0, 8)}] ${message}`;
  try {
    process.stderr.write(`${line}\n`);
  } catch {}
  if (logFile !== undefined) appendFileSync(logFile, `${line}\n`);
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const indent = (text) => text.trim().replace(/^/gm, "    ");
const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

async function hc(args) {
  try {
    const { stdout } = await exec("hc", args, { env: HC_ENV, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim() === "" ? {} : JSON.parse(stdout);
  } catch (err) {
    if (err.code === "ENOENT") throw new SetupError("hc is not on PATH");
    let detail;
    try {
      detail = JSON.parse(err.stderr).error;
    } catch {}
    const wrapped = new Error(`hc ${args[0]}: ${detail?.message ?? (err.stderr?.trim() || err.message)}`);
    wrapped.kind = detail?.kind;
    throw wrapped;
  }
}

async function hcText(args) {
  return (await exec("hc", args, { env: HC_ENV, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

// What makes pi ask its project-trust question (pi docs/security.md).
const TRUST_GATED = [
  ".pi/settings.json", ".pi/mcp.json", ".pi/extensions", ".pi/skills", ".pi/prompts",
  ".pi/themes", ".pi/SYSTEM.md", ".pi/APPEND_SYSTEM.md",
];

const readJsonOr = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

/**
 * Why pi workers would not start cleanly in `repo`, or null. Without a saved
 * trust decision, each worker stops at pi's trust prompt and reports no status.
 */
function trustProblem(repo) {
  const dir = realpathSync(repo);
  const home = os.homedir();
  let gated = TRUST_GATED.some((p) => existsSync(path.join(dir, p)));
  for (let d = dir; !gated && d !== home && path.dirname(d) !== d; d = path.dirname(d)) {
    gated = existsSync(path.join(d, ".agents", "skills"));
  }
  if (!gated) return null;
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
  const saved = savedTrust(readJsonOr(path.join(agentDir, "trust.json"), {}), dir);
  if (saved === true) return null;
  if (saved === false) {
    return `pi does not trust ${dir}, so the workers would skip its .pi files, such as its skills. Change that with /trust in pi there, or pass --approve.`;
  }
  if (readJsonOr(path.join(agentDir, "settings.json"), {}).defaultProjectTrust === "always") return null;
  return `pi has no trust decision for ${dir}, so each worker would stop at pi's trust prompt. Decide once: start pi in ${dir} and pick Trust, then run again. Or pass --approve to trust it for this run only.`;
}

async function git(args, cwd) {
  try {
    return (await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch (err) {
    throw new SetupError(`git ${args.join(" ")}: ${err.stderr?.trim() || err.message}`);
  }
}

async function openspecApply(repo, change) {
  let stdout;
  try {
    ({ stdout } = await exec("openspec", ["instructions", "apply", "--change", change, "--json"], {
      cwd: repo,
      maxBuffer: 64 * 1024 * 1024,
    }));
  } catch (err) {
    if (err.code === "ENOENT") throw new SetupError("openspec is not on PATH");
    throw new SetupError(`openspec instructions apply: ${(err.stderr || err.stdout || err.message).trim()}`);
  }
  return JSON.parse(stdout);
}

/** One pi agent in its own hc terminal. */
class Worker {
  constructor({ role, name, argv, cwd, labels }) {
    Object.assign(this, { role, name, argv, cwd, labels });
  }

  async start() {
    const labels = Object.entries(this.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
    const run = await hc([
      "run", "--json", "--bg", "--no-notify", "--outlive-parent", "--name", this.name, "--cwd", this.cwd,
      ...(RUNNER_TERMINAL ? ["--parent", RUNNER_TERMINAL] : []),
      ...labels, "--", ...this.argv,
    ]);
    const model = `${this.argv[2]}/${this.argv[4]}:${this.argv[6]}`;
    log(`started ${this.name} (${run.address}, ${model})`);
    const ready = await hc(["wait", "--json", "--timeout", "90", this.name]);
    if (ready.reason === "exit") {
      throw new RunFailure(`${this.name} exited at startup (code ${ready.exit_code}); see: hc read ${this.name}`);
    }
    if (!ready.ended) {
      const screen = await hcText(["read", "--lines", "0", this.name]).catch(() => "");
      const why = /Trust project folder\?/.test(screen) ? ": pi shows its project-trust prompt" : "";
      throw new RunFailure(`${this.name} was not ready after 90 s${why}; see: hc attach ${this.name}`);
    }
  }

  get() {
    return hc(["get", "--json", this.name]);
  }

  /** Send one message and follow the turn it starts until that turn ends. */
  async ask(text, limits) {
    const started = Date.now();
    const sent = await hc(["send", "--json", "--wait", "--timeout", String(CHECK_IN_S), this.name, text]);
    return this.follow(sent.wait ?? null, started, limits);
  }

  /**
   * Follow the current turn to its end: done, error, exit, a message that never
   * started a turn, or the hard time limit. At the soft limit the worker gets
   * the wrap-up message once.
   *
   * `afterTurn`: accept only a turn that ended after this one. A turn that a
   * person started is not ours, so `hc wait` keeps returning our last send's
   * finished turn at once; poll until a newer turn ends.
   */
  async follow(first, started, { softMs, hardMs, wrapUp } = {}, { afterTurn } = {}) {
    let wait = first;
    let wrapped = false;
    let noted = started;
    let notStarted = null;
    for (;;) {
      if (wait?.reason === "exit") return { kind: "exit", exitCode: wait.exit_code };
      if (wait?.reason === "status" && wait.ended && afterTurn !== undefined && wait.turn <= afterTurn) {
        await sleep(5_000);
      } else if (wait?.reason === "status" && wait.ended) {
        if (wait.status === "blocked") {
          await this.untilUnblocked();
          wait = null;
          continue;
        }
        return { kind: wait.status === "error" ? "error" : "done" };
      }
      const now = Date.now();
      if (wait?.reason === "not_started" && notStarted === null) notStarted = now;
      if (notStarted !== null && now - notStarted > MIN) {
        if ((await this.get()).status?.state !== "working") return { kind: "not-delivered" };
        notStarted = null;
      }
      if (hardMs !== undefined && now - started > hardMs) {
        log(`${this.name}: the turn passed ${Math.round(hardMs / MIN)} min; interrupting it`);
        await hc(["interrupt", "--json", this.name]).catch((err) => log(err.message));
        return { kind: "hard-timeout" };
      }
      if (softMs !== undefined && wrapUp !== undefined && !wrapped && now - started > softMs) {
        log(`${this.name}: the turn passed ${Math.round(softMs / MIN)} min; asking it to wrap up`);
        await hc(["send", "--json", "--if", "working", this.name, wrapUp]).catch((err) => log(err.message));
        wrapped = true;
      }
      if (now - noted >= 5 * MIN) {
        log(`${this.name}: still working (${Math.round((now - started) / MIN)} min)`);
        noted = now;
      }
      wait = await hc(["wait", "--json", "--timeout", String(CHECK_IN_S), this.name]);
    }
  }

  async untilUnblocked() {
    log(`${this.name} is blocked and needs a person: hc attach ${this.name}   (ctrl+\\ detaches)`);
    for (;;) {
      await sleep(10_000);
      const t = await this.get();
      if (t.state !== "live" || t.status?.state !== "blocked") return;
    }
  }

  async remove() {
    await hc(["kill", "--json", this.name]).catch(() => {});
    await hc(["rm", "--json", this.name]).catch(() => {});
  }
}

const ANSWER = /^## Answer\b/m;

/**
 * The worker wrote a question to `file` and ended its turn. Wait until a person
 * answers in the session and that turn ends. Keep the question and the answer
 * as decision-<n>.md, which the reviewers get: they cannot see the session.
 */
async function askPerson(worker, file, limits, decisions) {
  const question = await readFile(file, "utf8");
  log(`${worker.name} needs a decision:\n${indent(question)}`);
  log(`answer it in the session: hc attach ${worker.name}   (ctrl+\\ detaches); the run goes on when that turn ends`);
  const turnAtQuestion = (await worker.get()).turn;
  for (;;) {
    await sleep(5_000);
    const t = await worker.get();
    if (t.state !== "live") return { kind: "exit", exitCode: t.exit_code };
    if (t.turn > turnAtQuestion || t.status?.state === "working") break;
  }
  const result = await worker.follow(null, Date.now(), limits, { afterTurn: turnAtQuestion });
  if (result.kind === "exit") return result;
  const after = existsSync(file) ? await readFile(file, "utf8") : null;
  // A changed file without an answer is a new question: turn() asks again.
  if (after !== null && after !== question && !ANSWER.test(after)) return result;
  const record = after ?? question;
  const kept = path.join(path.dirname(file), `decision-${decisions.length + 1}.md`);
  await writeFile(
    kept,
    ANSWER.test(record)
      ? record
      : `${record.trimEnd()}\n\n## Answer\n(given in the session of ${worker.name}; the words were not recorded)\n`,
  );
  await rm(file, { force: true });
  decisions.push(kept);
  log(`decision recorded: ${kept}`);
  return result;
}

/**
 * One turn with the recoveries every role shares: one retry after an error,
 * and, with `needsInput`, a person's answer when the worker asks for one.
 */
async function turn(worker, text, limits, { needsInput, decisions = [] } = {}) {
  let result = await worker.ask(text, limits);
  let errors = 0;
  for (;;) {
    if (result.kind === "exit") {
      throw new RunFailure(`${worker.name} exited (code ${result.exitCode}); see: hc read ${worker.name}`);
    }
    if (result.kind === "not-delivered") {
      throw new RunFailure(`${worker.name} did not start on its message; see: hc read ${worker.name}`);
    }
    if (result.kind === "error") {
      errors += 1;
      if (errors > 1) throw new RunFailure(`${worker.name} reported an error twice; see: hc read ${worker.name}`);
      log(`${worker.name} reported an error; asking it to continue`);
      result = await worker.ask(P.afterError(), limits);
      continue;
    }
    if (result.kind === "hard-timeout") log(`${worker.name}: the turn was interrupted at its time limit`);
    if (needsInput !== undefined && existsSync(needsInput)) {
      result = await askPerson(worker, needsInput, limits, decisions);
      continue;
    }
    return result;
  }
}

async function readAxis(file, spec) {
  if (!existsSync(file)) return { errors: ["the file does not exist"] };
  let value;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    return { errors: [`the file is not JSON: ${err.message}`] };
  }
  return { axis: value, errors: axisErrors(value, { spec }) };
}

function wholeNumber(value, flag, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new SetupError(`${flag} must be a whole number of 0 or more`);
  return n;
}

function parseOptions() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        change: { type: "string" },
        profile: { type: "string" },
        profiles: { type: "string" },
        cwd: { type: "string" },
        base: { type: "string" },
        "max-rounds": { type: "string" },
        "max-continues": { type: "string" },
        "turn-minutes": { type: "string" },
        approve: { type: "boolean", default: false },
        keep: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        cleanup: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    throw new SetupError(`${err.message}\n\n${USAGE}`);
  }
  return {
    change: values.change,
    profile: values.profile,
    profiles: values.profiles ?? path.join(HERE, "profiles.json"),
    cwd: path.resolve(values.cwd ?? process.cwd()),
    base: values.base,
    maxRounds: wholeNumber(values["max-rounds"], "--max-rounds", 3),
    maxContinues: wholeNumber(values["max-continues"], "--max-continues", 5),
    turnMinutes: Math.max(1, wholeNumber(values["turn-minutes"], "--turn-minutes", 30)),
    approve: values.approve,
    keep: values.keep,
    dryRun: values["dry-run"],
    cleanup: values.cleanup,
    help: values.help,
  };
}

async function main() {
  const opts = parseOptions();
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.change === undefined) throw new SetupError(`--change is required\n\n${USAGE}`);
  const change = opts.change;
  const { slug, names } = workerNames(change);

  if (opts.cleanup) {
    for (const name of Object.values(names)) {
      await hc(["kill", "--json", name]).catch(() => {});
      const removed = await hc(["rm", "--json", name]).catch(() => null);
      if (removed !== null) log(`removed ${name}`);
    }
    return 0;
  }

  // Preflight: every check runs before a worker starts.
  const repo = (await git(["rev-parse", "--show-toplevel"], opts.cwd)).trim();
  const profilesText = await readFile(opts.profiles, "utf8").catch((err) => {
    if (err.code !== "ENOENT") throw err;
    throw new SetupError(
      `no profiles file at ${opts.profiles}; copy profiles.example.json to profiles.json in ${HERE} and set your provider and models`,
    );
  });
  const profile = resolveProfile(JSON.parse(profilesText), opts.profile);
  const apply = await openspecApply(repo, change);
  if (apply.state === "blocked") {
    const missing = apply.missingArtifacts?.length ? ` Missing artifacts: ${apply.missingArtifacts.join(", ")}.` : "";
    throw new SetupError(`change ${change} is blocked: ${apply.instruction ?? ""}${missing}`);
  }
  if (apply.progress.remaining === 0 && opts.base === undefined) {
    throw new SetupError(`every task of ${change} is ticked already. To review that work, give --base <commit before it>.`);
  }
  let base = (await git(["rev-parse", "HEAD"], repo)).trim();
  if (opts.base !== undefined) {
    base = (await git(["rev-parse", "--verify", `${opts.base}^{commit}`], repo)).trim();
    await git(["merge-base", "--is-ancestor", base, "HEAD"], repo).catch(() => {
      throw new SetupError(`--base ${opts.base} is not an ancestor of HEAD`);
    });
  }
  const trust = opts.approve ? null : trustProblem(repo);
  if (trust !== null) throw new SetupError(trust);
  const statusAtStart = await git(["status", "--porcelain"], repo);
  const tracked = statusAtStart.split("\n").filter((line) => line !== "" && !line.startsWith("??"));
  if (tracked.length > 0) {
    throw new SetupError(`the working tree has uncommitted changes; commit or stash them first:\n${tracked.join("\n")}`);
  }
  const live = (await hc(["ls", "--json"])).terminals ?? [];
  const taken = live.filter((t) => t.state === "live" && Object.values(names).includes(t.name)).map((t) => t.name);
  if (taken.length > 0) {
    throw new SetupError(
      `terminals of an earlier run are still live: ${taken.join(", ")}. Look with hc attach <name>, or remove them: runner.mjs --cleanup --change ${change}`,
    );
  }

  const workers = {};
  for (const [role, spec] of Object.entries(ROLES)) {
    workers[role] = new Worker({
      role,
      name: names[role],
      argv: piArgv(role, profile.bindings[role], path.join(HERE, "roles", spec.file), `osr ${change} ${role}`, {
        approve: opts.approve,
      }),
      cwd: repo,
      labels: { "osr-change": slug, "osr-role": role, where: `osr ${change} ${spec.short}` },
    });
  }
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const runDir = path.join(stateHome, "openspec-runner", path.basename(repo), change, stamp());

  if (opts.dryRun) {
    const plan = {
      repo,
      change,
      profile: profile.id,
      base,
      progress: apply.progress,
      runDir,
      workers: Object.fromEntries(Object.values(workers).map((w) => [w.name, w.argv.join(" ")])),
    };
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }

  await mkdir(runDir, { recursive: true });
  logFile = path.join(runDir, "log.txt");
  const file = (name) => path.join(runDir, name);
  const range = `${base}..HEAD`;
  await writeJson(file("run.json"), { change, repo, profile, base, names, started: new Date().toISOString() });
  log(`run files: ${runDir}`);
  log(`${change}: ${apply.progress.complete}/${apply.progress.total} tasks ticked; base ${base.slice(0, 12)}; profile ${profile.id}`);

  const spawned = [];
  const starting = {};
  const ensure = (role) => {
    starting[role] ??= (async () => {
      spawned.push(workers[role]);
      await workers[role].start();
      return workers[role];
    })();
    return starting[role];
  };
  const stopWorkers = () => Promise.all(spawned.map((w) => w.remove()));
  // `hc kill` on the runner's terminal sends SIGHUP. After a hangup, writes to
  // the gone terminal fail; the log file still gets every line.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, async () => {
      log(`${signal}: stopping${opts.keep ? "; --keep leaves the workers live" : " the workers"}`);
      if (!opts.keep) await stopWorkers();
      process.exit(130);
    });
  }

  const needsInput = file("needs-input.md");
  const decisions = [];
  const implLimits = (report) => ({
    softMs: opts.turnMinutes * MIN,
    hardMs: opts.turnMinutes * 1.5 * MIN,
    wrapUp: P.wrapUp(report),
  });
  const reviewLimits = (verdictFile) => ({ softMs: 20 * MIN, hardMs: 30 * MIN, wrapUp: P.wrapUp(verdictFile) });
  const commitsSince = async () => {
    const out = (await git(["log", "--reverse", "--format=%H%x09%s", range], repo)).trim();
    return out === "" ? [] : out.split("\n").map((line) => {
      const [sha, ...header] = line.split("\t");
      return { sha, header: header.join("\t") };
    });
  };
  const commitLeftovers = async (report) => {
    const fresh = newStatusLines(await git(["status", "--porcelain"], repo), statusAtStart);
    if (fresh.length === 0) return;
    log(`${fresh.length} uncommitted path(s); asking the committer`);
    const committer = await ensure("committer");
    await turn(committer, P.commit({ change, report }), {
      softMs: 5 * MIN,
      hardMs: 8 * MIN,
      wrapUp: "Time is up. Commit what is staged now and end your turn.",
    });
    const left = newStatusLines(await git(["status", "--porcelain"], repo), statusAtStart);
    if (left.length > 0) log(`still uncommitted after the committer:\n${indent(left.join("\n"))}`);
  };

  let implReport = "(no implementer report: every task was ticked before this run)";
  let summaryFile;
  let approved = false;
  let round = 0;
  try {
    // Phase 1: implement until every task is ticked. A turn that ticks no new
    // task stops the run: the implementer is stuck or waits for a person.
    if (apply.progress.remaining > 0) {
      const impl = await ensure("implementer");
      implReport = file("impl-r0.md");
      log(`implementing: ${apply.progress.remaining} open task(s)`);
      await turn(impl, P.implement({ change, report: implReport, needsInput }), implLimits(implReport), {
        needsInput,
        decisions,
      });
      let ticked = apply.progress.complete;
      for (let continues = 0; ; ) {
        const { progress } = await openspecApply(repo, change);
        log(`tasks: ${progress.complete}/${progress.total} ticked`);
        if (progress.remaining === 0) break;
        if (progress.complete <= ticked || continues >= opts.maxContinues) {
          const why = progress.complete <= ticked ? "its last turn ticked no task" : `${continues} extra turns are used`;
          throw new RunFailure(
            `the implementer stopped with ${progress.remaining} open task(s): ${why}. Read ${implReport}, then talk to it: hc attach ${impl.name}`,
          );
        }
        ticked = progress.complete;
        continues += 1;
        log(`continuing (${continues}/${opts.maxContinues})`);
        await turn(
          impl,
          P.continueImplementing({ change, open: progress.remaining, report: implReport, needsInput }),
          implLimits(implReport),
          { needsInput, decisions },
        );
      }
      await commitLeftovers(implReport);
    }
    // Fail fast: an empty implementation must not spend two reviews.
    if ((await commitsSince()).length === 0) {
      throw new RunFailure(`there are no commits in ${range}; read ${implReport}`);
    }

    // Phase 2: review loop. Two axes in parallel; each worker keeps its own
    // earlier reviews. Only a failing axis reviews again (a trade-off: a fix
    // can break an approved axis unseen).
    const [std, spec, sum] = await Promise.all(["standardsReviewer", "specReviewer", "reviewSummarizer"].map(ensure));
    const contextFiles = Object.values(apply.contextFiles ?? {}).flat();
    const shared = P.reviewContext({ range, change, contextFiles, report: implReport, decisions });
    const askAxis = async (worker, text, verdictFile, isSpec) => {
      await turn(worker, text, reviewLimits(verdictFile));
      let read = await readAxis(verdictFile, isSpec);
      if (read.errors.length > 0) {
        log(`${worker.name}: the verdict file is not valid (${read.errors.join("; ")}); asking again`);
        await turn(worker, P.fixVerdictFile({ file: verdictFile, errors: read.errors }), reviewLimits(verdictFile));
        read = await readAxis(verdictFile, isSpec);
        if (read.errors.length > 0) {
          throw new RunFailure(`${worker.name} wrote no valid verdict to ${verdictFile}: ${read.errors.join("; ")}`);
        }
      }
      return read.axis;
    };

    let standards = null;
    let specAxis = null;
    let standardsFile;
    let specFile;
    let fixReport;
    for (;;) {
      const criteria = checklistFromTasks((await openspecApply(repo, change)).tasks);
      const checklist = checklistBlock(criteria);
      log(`review round ${round}`);
      const jobs = [];
      if (standards?.verdict !== "approve") {
        standardsFile = file(`standards-r${round}.json`);
        const text = round === 0
          ? P.standardsReview({ shared, verdictFile: standardsFile })
          : P.reReview({ range, fixReport, decisions, verdictFile: standardsFile });
        jobs.push(askAxis(std, text, standardsFile, false).then((axis) => { standards = axis; }));
      }
      if (specAxis?.verdict !== "approve") {
        const rawFile = file(`spec-r${round}.json`);
        const text = round === 0
          ? P.specReview({ shared, checklist, verdictFile: rawFile })
          : P.reReview({ range, fixReport, decisions, verdictFile: rawFile, spec: true, checklist });
        jobs.push(askAxis(spec, text, rawFile, true).then(async (axis) => {
          specAxis = enforceChecklist(axis, criteria);
          specFile = file(`spec-r${round}.gated.json`);
          await writeJson(specFile, specAxis);
          if (axis.verdict === "approve" && specAxis.verdict !== "approve") {
            log("the checklist gate turned the spec approval into request_changes");
          }
        }));
      }
      await Promise.all(jobs);
      approved = standards.verdict === "approve" && specAxis.verdict === "approve";
      log(`round ${round}: standards ${standards.verdict}, spec ${specAxis.verdict}`);

      summaryFile = file(`summary-r${round}.md`);
      await turn(sum, P.summarize({ range, standardsFile, specFile, summaryFile }), {
        softMs: 15 * MIN,
        hardMs: 20 * MIN,
        wrapUp: P.wrapUp(summaryFile),
      });
      if (!existsSync(summaryFile)) {
        log("the summarizer wrote no summary; the verdict files stand alone");
        summaryFile = undefined;
      }
      if (approved || round >= opts.maxRounds) break;

      round += 1;
      const requests = [...standards.changeRequests, ...specAxis.changeRequests];
      const changesFile = file(`changes-r${round - 1}.md`);
      await writeFile(changesFile, `# Change requests after review round ${round - 1}\n\n${bullets(requests)}\n`);
      fixReport = file(`impl-r${round}.md`);
      log(`fix round ${round}/${opts.maxRounds}: ${requests.length} change request(s)`);
      const impl = await ensure("implementer");
      await turn(
        impl,
        P.fix({ changesFile, summaryFile: summaryFile ?? `${standardsFile} and ${specFile}`, report: fixReport, needsInput }),
        implLimits(fixReport),
        { needsInput, decisions },
      );
      await commitLeftovers(fixReport);
    }

    const commits = await commitsSince();
    const head = (await git(["rev-parse", "HEAD"], repo)).trim();
    await writeJson(file("result.json"), {
      change, approved, rounds: round, base, head, commits, summary: summaryFile,
      verdicts: { standards: standardsFile, spec: specFile },
    });
    console.log(`${change}: ${approved ? "APPROVED" : "NOT APPROVED"} after ${round} fix round(s)`);
    console.log(`commits (${commits.length}):\n${indent(commits.map((c) => `${c.sha.slice(0, 12)} ${c.header}`).join("\n"))}`);
    if (summaryFile !== undefined) console.log(`review: ${summaryFile}`);
    console.log(`run files: ${runDir}`);
    if (approved && !opts.keep) {
      await stopWorkers();
    } else {
      console.log(`workers: ${spawned.map((w) => w.name).join(", ")} (hc attach <name>; remove: runner.mjs --cleanup --change ${change})`);
    }
    if (approved) console.log(`next: archive inline with the openspec-archive-change skill`);
    return approved ? 0 : 1;
  } catch (err) {
    if (!(err instanceof RunFailure)) throw err;
    log(`stopped: ${err.message}`);
    await writeJson(file("result.json"), { change, approved: false, stopped: err.message, base });
    console.log(`${change}: STOPPED. ${err.message}`);
    console.log(`run files: ${runDir}`);
    if (spawned.length > 0) {
      console.log(`workers: ${spawned.map((w) => w.name).join(", ")} (hc attach <name>; remove: runner.mjs --cleanup --change ${change})`);
    }
    console.log(`to go on later: runner.mjs --change ${change} --base ${base}`);
    return 3;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`openspec-runner: ${err.message}\n`);
    process.exit(err instanceof SetupError ? 2 : 3);
  },
);
