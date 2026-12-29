// Pure helpers for openspec-runner: roles, profiles, worker names, pi command
// lines, the checklist gate, and verdict validation. No I/O here, so
// lib.test.mjs covers all of it.

import path from "node:path";

/**
 * The roles the runner spawns. `file` is the role prompt in ./roles/, given to
 * pi with --append-system-prompt. `tools` is the pi --tools allowlist.
 * `skills: false` adds --no-skills: only the implementer needs the
 * openspec-apply-change skill.
 */
export const ROLES = {
  implementer: {
    short: "impl",
    file: "implementer.md",
    tools: "read,bash,edit,write,mem_*,cbm_*",
    skills: true,
  },
  committer: { short: "commit", file: "committer.md", tools: "read,bash", skills: false },
  standardsReviewer: {
    short: "std",
    file: "standards-reviewer.md",
    tools: "read,bash,write,cbm_*",
    skills: false,
  },
  specReviewer: {
    short: "spec",
    file: "spec-reviewer.md",
    tools: "read,bash,write,cbm_*",
    skills: false,
  },
  reviewSummarizer: { short: "sum", file: "summarizer.md", tools: "read,bash,write", skills: false },
};

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Resolve one profile of a profiles document into a model binding per role.
 * Throws when the profile is unknown or a role has no valid binding.
 */
export function resolveProfile(doc, id) {
  const profileId = id ?? doc.default;
  const profile = doc.profiles?.[profileId];
  if (profile === undefined) {
    const known = Object.keys(doc.profiles ?? {}).join(", ");
    throw new Error(`unknown profile "${profileId}"; known: ${known}`);
  }
  const bindings = {};
  for (const role of Object.keys(ROLES)) {
    const binding = profile.roles?.[role];
    const provider = binding?.provider ?? profile.provider;
    if (typeof binding?.model !== "string" || typeof provider !== "string") {
      throw new Error(`profile "${profileId}" has no provider and model for role ${role}`);
    }
    const thinking = binding.thinking ?? "medium";
    if (!THINKING.has(thinking)) {
      throw new Error(`profile "${profileId}", role ${role}: bad thinking level "${thinking}"`);
    }
    bindings[role] = { provider, model: binding.model, thinking };
  }
  return { id: profileId, bindings };
}

/**
 * hc terminal names for one change: unique per change, so two changes can run
 * at once. hc allows 1-32 characters of a-z 0-9 - _.
 */
export function workerNames(change) {
  const slug =
    change
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .slice(0, 25)
      .replace(/^-+|-+$/g, "") || "change";
  const names = {};
  for (const [role, { short }] of Object.entries(ROLES)) names[role] = `${slug}-${short}`;
  return { slug, names };
}

/**
 * The pi command line for one role. `approve` adds pi's --approve: trust the
 * project's .pi files for this process only.
 */
export function piArgv(role, binding, roleFile, sessionName, { approve = false } = {}) {
  const spec = ROLES[role];
  if (spec === undefined) throw new Error(`unknown role ${role}`);
  return [
    "pi",
    "--provider",
    binding.provider,
    "--model",
    binding.model,
    "--thinking",
    binding.thinking,
    "--tools",
    spec.tools,
    "--append-system-prompt",
    roleFile,
    ...(spec.skills ? [] : ["--no-skills"]),
    ...(approve ? ["--approve"] : []),
    "--name",
    sessionName,
  ];
}

/**
 * pi's saved trust decision for `dir`: the closest entry for it or a parent in
 * ~/.pi/agent/trust.json. true or false, or undefined when there is none.
 */
export function savedTrust(trust, dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (Object.hasOwn(trust, d)) return trust[d] === true;
    if (path.dirname(d) === d) return undefined;
  }
}

/**
 * The checklist the spec reviewer must cover, from the `tasks` array of
 * `openspec instructions apply --json`. The id is the task's own number
 * ("1.3") when its description starts with one, else "T<openspec id>".
 */
export function checklistFromTasks(tasks) {
  const seen = new Set();
  return tasks.map((task) => {
    const match = /^(\d+(?:\.\d+)*)\s/.exec(task.description ?? "");
    let id = match ? match[1] : `T${task.id}`;
    if (seen.has(id)) id = `T${task.id}`;
    seen.add(id);
    return { id, text: (task.description ?? "").trim(), done: task.done === true };
  });
}

/** The numbered checklist block for the spec reviewer's message. */
export function checklistBlock(criteria) {
  if (criteria.length === 0) return "(the change has no tasks)";
  return criteria.map((c) => `- ${c.id} [${c.done ? "x" : " "}] ${c.text}`).join("\n");
}

/**
 * Validate a reviewer's verdict file (already JSON-parsed). Returns the list
 * of problems; an empty list means the verdict is usable.
 */
export function axisErrors(value, { spec = false } = {}) {
  const errors = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["the file must hold one JSON object"];
  }
  if (value.verdict !== "approve" && value.verdict !== "request_changes") {
    errors.push('"verdict" must be "approve" or "request_changes"');
  }
  if (typeof value.report !== "string" || value.report.trim() === "") {
    errors.push('"report" must be a non-empty string');
  }
  const crs = value.changeRequests;
  if (!Array.isArray(crs) || crs.some((cr) => typeof cr !== "string")) {
    errors.push('"changeRequests" must be an array of strings');
  } else if (value.verdict === "request_changes" && crs.length === 0) {
    errors.push('"changeRequests" must not be empty when "verdict" is "request_changes"');
  }
  if (spec) {
    const criteria = value.criteria;
    if (!Array.isArray(criteria)) {
      errors.push('"criteria" must be an array of {id, met, evidence}');
    } else {
      criteria.forEach((c, i) => {
        if (
          c === null ||
          typeof c !== "object" ||
          typeof c.id !== "string" ||
          typeof c.met !== "boolean" ||
          typeof c.evidence !== "string"
        ) {
          errors.push(`"criteria[${i}]" must be {"id": string, "met": boolean, "evidence": string}`);
        }
      });
    }
  }
  return errors;
}

/**
 * Trust the checklist, not the verdict. A task that is not
 * ticked in tasks.md is always a gap. An "approve" that leaves a task
 * unreviewed or not met becomes "request_changes", with one change request
 * per gap.
 */
export function enforceChecklist(axis, criteria) {
  const unticked = criteria
    .filter((c) => !c.done)
    .map((c) => `Task ${c.id} is not ticked in tasks.md: ${c.text}`);
  const gaps = [...unticked];
  if (axis.verdict === "approve") {
    const byId = new Map(axis.criteria.map((c) => [c.id, c]));
    for (const c of criteria) {
      const reported = byId.get(c.id);
      if (reported === undefined) gaps.push(`Task ${c.id} was not reviewed: ${c.text}`);
      else if (!reported.met) gaps.push(`Task ${c.id} is not met (${reported.evidence}): ${c.text}`);
    }
  }
  if (gaps.length === 0) return axis;
  return {
    ...axis,
    verdict: "request_changes",
    report: `${axis.report}\n\n## Checklist gate (openspec-runner)\n${gaps.map((g) => `- ${g}`).join("\n")}`,
    changeRequests: [...axis.changeRequests, ...gaps],
  };
}

/** `- item` lines, or "(none)". */
export function bullets(items) {
  return items.length === 0 ? "(none)" : items.map((item) => `- ${item}`).join("\n");
}

/**
 * Lines of `git status --porcelain` that are new since the run started. The
 * runner allows untracked files at start; they must not count as work to
 * commit.
 */
export function newStatusLines(now, atStart) {
  const before = new Set(atStart.split("\n").filter(Boolean));
  return now.split("\n").filter((line) => line !== "" && !before.has(line));
}
