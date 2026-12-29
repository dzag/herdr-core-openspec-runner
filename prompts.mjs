// The messages the runner sends with `hc send`. Role prompts (the standing
// instructions) live in ./roles/. Long content travels as file paths: the
// workers read the files.

import { bullets } from "./lib.mjs";

const askRule = (needsInput) =>
  `If you must ask a person (the skill or the task tells you to pause), write the question, the options, and your recommendation to ${needsInput}, then end your turn. Do not use a question tool. When the person answers, first add a "## Answer" section with their exact words to that file, then go on.`;

const decisionsBlock = (decisions) => `## Decisions a person made during this run
${bullets(decisions)}
Treat these decisions as given. You cannot see the implementer's session.`;

export function implement({ change, report, needsInput }) {
  return `Apply OpenSpec change \`${change}\` with the openspec-apply-change skill. Work through every open task in order.

Rules for this run:
- Make real source changes. Tick a task in tasks.md only when its specified behavior is done.
- Commit finished work as you go, with the repository's commit conventions. Format and lint before every commit, as your role says.
- Before you end this turn, write your report to ${report}: tasks finished, files changed, tests added, every validation command with its exit code, decisions made, and what remains.
- ${askRule(needsInput)}`;
}

export function continueImplementing({ change, open, report, needsInput }) {
  return `${open} task(s) of change \`${change}\` are still open in tasks.md. Continue with the next open task. The same rules apply.

Before you end this turn, update ${report} so that it covers all your work on this change so far. ${askRule(needsInput)}`;
}

export function wrapUp(file) {
  return `Time is up for this turn. Stop starting new work. Commit what is done and green, tick only finished tasks, write ${file}, and end your turn.`;
}

export function afterError() {
  return "An error stopped your last turn. Continue from where you stopped. The same rules apply.";
}

export function commit({ change, report }) {
  return `Commit the still-uncommitted work for OpenSpec change \`${change}\`, including its planning files in openspec/changes/${change}/. The implementer's report is ${report}. When everything is committed already, commit nothing. End your turn with one line that says what you committed.`;
}

/** The context block both reviewers receive. */
export function reviewContext({ range, change, contextFiles, report, decisions }) {
  return `## Under review
Git range: ${range}. Start with \`git diff ${range}\` and \`git log ${range}\`. Read the code as it is now, not only the diff. Do not change any file except your verdict file. Do not commit.

## Originating change
OpenSpec change \`${change}\`. Its planning files:
${bullets(contextFiles)}

## Implementer's report
${report}

${decisionsBlock(decisions)}`;
}

const axisOutput = (file) => `## Output
Write your verdict as JSON to ${file}, then end your turn:
{"verdict": "approve" | "request_changes", "report": "<findings with file:line evidence, hard violations first>", "changeRequests": ["<one concrete, actionable change>"]}
"changeRequests" must not be empty when "verdict" is "request_changes".`;

const specOutput = (file) => `## Output
Write your verdict as JSON to ${file}, then end your turn:
{"verdict": "approve" | "request_changes", "report": "<findings with file:line evidence>", "changeRequests": ["<one concrete, actionable change>"], "criteria": [{"id": "<checklist id>", "met": true | false, "evidence": "<file:line evidence, or why it is not met>"}]}
"criteria" must have one entry for each checklist id. "changeRequests" must not be empty when "verdict" is "request_changes".`;

export function standardsReview({ shared, verdictFile }) {
  return `Review this change against the repository's own documented standards.

${shared}

## Process
1. Before you judge, read the repository's agent instructions (AGENTS.md, CLAUDE.md, or similar, at the root and in each affected package), its domain glossary if it has one, and every rule or standards file those instructions point to for the affected code.
2. If the repository records architecture or decisions (architecture docs, ADRs), check that structural changes are recorded where its rules require.
3. Judge: file size and module boundaries, typing, comment quality, names against the domain vocabulary, test placement, and documentation written to the repository's writing rules.
4. Flag common smells: unclear names, duplication, speculative generality, feature envy, leaky abstractions, dead options.
5. Run the repository's documented typecheck and lint commands for each affected package. A failure is a hard violation.
6. Keep hard rule violations (cite the rule file and line) apart from judgement calls.
7. Give "approve" only when there is no hard violation.

${axisOutput(verdictFile)}`;
}

export function specReview({ shared, checklist, verdictFile }) {
  return `Review this change for correctness against what the OpenSpec change asks for.

${shared}

## Checklist (the change's tasks; [x] means ticked in tasks.md)
${checklist}

## Process
1. For each checklist id, report met or not met in "criteria", with file:line evidence from the change. Every id must appear. An id without evidence is not met. A ticked box is not evidence.
2. Read the proposal, the design, and the delta specs. Judge every other requirement and scenario the same way in the report.
3. Look for correctness defects in the new logic: edge cases, timer and race behavior, error paths, resource cleanup, and state that leaks between calls or renders.
4. Check that the tests prove the claimed behavior and do not only restate it. Name each requirement that has no test.
5. Run the repository's documented test command for each affected package and report the result.
6. Flag scope creep: changes the OpenSpec change did not ask for.
7. Give "approve" only when every checklist id and requirement is met and you found no correctness defect.

${specOutput(verdictFile)}`;
}

export function reReview({ range, fixReport, decisions, verdictFile, spec = false, checklist = "" }) {
  return `A fixer changed the code in response to the change requests. Review the full current state of the work again (git range ${range}). Make sure the change requests on your axis are done and that the fix caused no regression.

## Fixer's report
${fixReport}

${decisionsBlock(decisions)}
${spec ? `\n## Checklist\n${checklist}\n\nReport one verdict for each checklist id in "criteria" again.\n` : ""}
${spec ? specOutput(verdictFile) : axisOutput(verdictFile)}`;
}

export function summarize({ range, standardsFile, specFile, summaryFile }) {
  return `Two reviewers examined the same change (git range ${range}). Write the one report a maintainer reads before merging.

- Standards axis verdict: ${standardsFile}
- Correctness and spec axis verdict, after the checklist gate: ${specFile}

## Process
1. Verify each claimed defect against the code before you repeat it. Read the files. Drop each finding that the code contradicts, and say which you dropped and why.
2. Merge duplicate findings from the two axes into one item.
3. Order the findings that remain: blockers first, then should-fix, then nits.
4. Give one overall verdict and the shortest path to merge.

Write the report as Markdown to ${summaryFile}, then end your turn. Do not change any other file.`;
}

export function fix({ changesFile, summaryFile, report, needsInput }) {
  return `The code review requested changes. Do every change request in ${changesFile}. The full review is ${summaryFile}.

- Add or adjust tests for behavior changes, and run the repository checks again.
- Commit as you go. Format and lint before every commit, as your role says. Keep the ticks in tasks.md true.
- Before you end this turn, write your report to ${report}: for each change request, what you changed and where, plus the format and lint commands with their exit codes.
- ${askRule(needsInput)}`;
}

export function fixVerdictFile({ file, errors }) {
  return `Your turn ended, but ${file} is missing or not valid:
${bullets(errors)}

Write ${file} now in the format the last message gave, then end your turn.`;
}
