// Unit tests for lib.mjs. Run in this directory: node --test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  axisErrors,
  checklistBlock,
  checklistFromTasks,
  enforceChecklist,
  newStatusLines,
  piArgv,
  resolveProfile,
  ROLES,
  savedTrust,
  workerNames,
} from "./lib.mjs";

const profilesDoc = JSON.parse(readFileSync(new URL("./profiles.example.json", import.meta.url), "utf8"));

test("every shipped profile binds every role", () => {
  for (const id of Object.keys(profilesDoc.profiles)) {
    const { bindings } = resolveProfile(profilesDoc, id);
    assert.deepEqual(Object.keys(bindings).sort(), Object.keys(ROLES).sort());
  }
  assert.equal(resolveProfile(profilesDoc).id, "general");
});

test("resolveProfile rejects an unknown profile and a missing role", () => {
  assert.throws(() => resolveProfile(profilesDoc, "nope"), /unknown profile "nope"/);
  const doc = { profiles: { p: { provider: "x", roles: { implementer: { model: "m" } } } } };
  assert.throws(() => resolveProfile(doc, "p"), /no provider and model for role committer/);
});

test("workerNames fit hc's name rules", () => {
  const { names } = workerNames("Migrate To TypeScript, with a very long name");
  for (const name of Object.values(names)) {
    assert.match(name, /^[a-z0-9_-]{1,32}$/);
  }
  assert.equal(workerNames("add-greet").names.implementer, "add-greet-impl");
});

test("piArgv adds --no-skills to every role except the implementer", () => {
  const binding = { provider: "example-provider", model: "m", thinking: "low" };
  assert.ok(!piArgv("implementer", binding, "/r.md", "s").includes("--no-skills"));
  assert.ok(piArgv("specReviewer", binding, "/r.md", "s").includes("--no-skills"));
  assert.deepEqual(piArgv("committer", binding, "/r.md", "s").slice(0, 9), [
    "pi", "--provider", "example-provider", "--model", "m", "--thinking", "low", "--tools", "read,bash",
  ]);
  assert.ok(!piArgv("committer", binding, "/r.md", "s").includes("--approve"));
  assert.ok(piArgv("committer", binding, "/r.md", "s", { approve: true }).includes("--approve"));
});

test("savedTrust takes the closest decision for the folder or a parent", () => {
  const trust = { "/work/projects": true, "/work/projects/bad": false };
  assert.equal(savedTrust(trust, "/work/projects/app"), true);
  assert.equal(savedTrust(trust, "/work/projects/bad/sub"), false);
  assert.equal(savedTrust(trust, "/tmp/toy"), undefined);
});

test("checklistFromTasks uses the task's own number and keeps ids unique", () => {
  const criteria = checklistFromTasks([
    { id: "1", description: "1.1 Add tsconfig", done: true },
    { id: "2", description: "1.1 Duplicate number", done: false },
    { id: "3", description: "Unnumbered task", done: false },
  ]);
  assert.deepEqual(
    criteria.map((c) => c.id),
    ["1.1", "T2", "T3"],
  );
  assert.equal(checklistBlock(criteria).split("\n")[0], "- 1.1 [x] 1.1 Add tsconfig");
  assert.equal(checklistBlock([]), "(the change has no tasks)");
});

test("axisErrors accepts a valid verdict and names each problem", () => {
  const ok = { verdict: "approve", report: "fine", changeRequests: [] };
  assert.deepEqual(axisErrors(ok), []);
  assert.deepEqual(axisErrors({ ...ok, criteria: [{ id: "1.1", met: true, evidence: "a.js:1" }] }, { spec: true }), []);
  assert.deepEqual(axisErrors([]), ["the file must hold one JSON object"]);
  const bad = axisErrors({ verdict: "maybe", report: "", changeRequests: "x" });
  assert.equal(bad.length, 3);
  assert.match(
    axisErrors({ verdict: "request_changes", report: "r", changeRequests: [] })[0],
    /must not be empty/,
  );
  assert.match(axisErrors(ok, { spec: true })[0], /"criteria" must be an array/);
});

test("enforceChecklist turns an approval with gaps into request_changes", () => {
  const criteria = [
    { id: "1.1", text: "first", done: true },
    { id: "1.2", text: "second", done: true },
    { id: "1.3", text: "third", done: true },
  ];
  const axis = {
    verdict: "approve",
    report: "looks good",
    changeRequests: [],
    criteria: [
      { id: "1.1", met: true, evidence: "a.js:1" },
      { id: "1.2", met: false, evidence: "no test" },
    ],
  };
  const gated = enforceChecklist(axis, criteria);
  assert.equal(gated.verdict, "request_changes");
  assert.deepEqual(gated.changeRequests, [
    "Task 1.2 is not met (no test): second",
    "Task 1.3 was not reviewed: third",
  ]);
  assert.match(gated.report, /Checklist gate/);
});

test("enforceChecklist keeps a clean approval and flags unticked tasks always", () => {
  const criteria = [{ id: "1.1", text: "first", done: true }];
  const axis = { verdict: "approve", report: "r", changeRequests: [], criteria: [{ id: "1.1", met: true, evidence: "e" }] };
  assert.equal(enforceChecklist(axis, criteria), axis);

  const unticked = [{ id: "1.1", text: "first", done: false }];
  const rejected = { verdict: "request_changes", report: "r", changeRequests: ["fix x"], criteria: [] };
  assert.deepEqual(enforceChecklist(rejected, unticked).changeRequests, [
    "fix x",
    "Task 1.1 is not ticked in tasks.md: first",
  ]);
});

test("newStatusLines ignores what was there at start", () => {
  assert.deepEqual(newStatusLines("?? junk\n M src/a.js\n", "?? junk\n"), [" M src/a.js"]);
  assert.deepEqual(newStatusLines("?? junk\n", "?? junk\n"), []);
});
