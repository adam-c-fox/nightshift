import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { agentEnv, buildAgentSettings, CLAUDE_TOKEN } from "./agent-env.js";
import { envLookup } from "./env.js";
import { runWithWatchdog, type WatchdogResult } from "./process.js";
import type { ClassifiedCheck } from "./checks.js";
import { projectEnvFiles, type RepoConfig } from "./project.js";
import { runtimeSettings } from "./settings.js";
import type { IssueComment } from "./issue-tracker.js";
import type { CandidateVerdict, ConfirmBatch, Confidence, Decision, Followup, FixResolution, ReviewCandidate, ReviewFinding, ReviewLens, ReviewRisk, Ruling, RunUsage, Severity, TestResult, ThreadReport, ThreadVerdict, Verdict, VerifyResult } from "./types.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const REVIEW_MD = path.join(ROOT, "prompts", "review.md");
const FIX_MD = path.join(ROOT, "prompts", "fix.md");
const FIX_REVIEW_MD = path.join(ROOT, "prompts", "fix-review.md");
const CONFIRM_MD = path.join(ROOT, "prompts", "confirm.md");
const PR_COMMENTS_MD = path.join(ROOT, "prompts", "pr-comments.md");
const DEDUPE_MD = path.join(ROOT, "prompts", "dedupe.md");
const lensMd = (lens: ReviewLens) => path.join(ROOT, "prompts", `review-${lens}.md`);
export const LAYER_SEPARATOR = "\n\n---\n\n";

export interface TicketBrief {
  ticketId: string;
  ticketName: string;
  context: string[];
  linearDesc: string;
  linearComments: IssueComment[];
  linearUrl: string;
  state: string;
  prComments?: boolean;
}

function commentLines(comments: IssueComment[]): string[] {
  if (comments.length === 0) return [];
  const items = comments.map(c => `  - ${c.author}, ${c.createdAt.slice(0, 10)}: ${c.body.replace(/\n/g, "\n    ")}`);
  return [`**Linear comments (oldest first):**`, ...items, ``];
}

function ticketSection(brief: TicketBrief): string[] {
  const ctx = brief.context.length > 0 ? brief.context.map(c => `  - ${c}`).join("\n") : "  - (none provided)";
  return [
    `## Ticket: ${brief.ticketId} – ${brief.ticketName}`,
    ``,
    `**Linear URL:** ${brief.linearUrl}`,
    `**Linear state:** ${brief.state}`,
    `**Linear description:**`,
    `  ${brief.linearDesc || "(no description)"}`,
    ``,
    ...commentLines(brief.linearComments),
    `**Additional context from the operator:**`,
    ctx,
    ``,
    `---`,
  ];
}

export function buildPrompt(brief: TicketBrief): string {
  return [
    ...ticketSection(brief),
    `Work on this ticket now.`,
    `Follow the TDD process in the operating instructions exactly.`,
    ...(brief.prComments ? [``, readFileSync(PR_COMMENTS_MD, "utf-8"), ``] : []),
    `When you are finished, end your final message with the ---REPORT--- block as specified in the operating instructions §6.`,
  ].join("\n");
}

function threadsLine(threads: ThreadReport[]): string[] {
  return threads.length === 0 ? [] : [`Threads: ${threads.map(t => `${t.id} ${t.verdict} ${t.reason}`).join("; ")}`];
}

function reportSummary(report: AgentReport | undefined): string[] {
  if (!report) return [`(the implementation produced no report)`];
  return [
    `Title: ${report.title || "(none)"}`,
    `Summary: ${report.summary || "(none)"}`,
    `Files created: ${report.filesCreated.join(", ") || "(none)"}`,
    `Files modified: ${report.filesModified.join(", ") || "(none)"}`,
    `Tests: ${report.tests.map(t => `${t.name} [${t.result}]`).join("; ") || "(none)"}`,
    `Notes: ${report.notes || "(none)"}`,
    ...threadsLine(report.threads),
  ];
}

export interface RelatedBranch {
  ticketId: string;
  branch: string;
}

const CHECK_LABELS: Record<ClassifiedCheck["status"], string> = {
  passed: "passed", regression: "REGRESSION (passed before the change, fails now)",
  "pre-existing": "pre-existing failure (failed before the change too)", new: "new check",
  "not-run": "DID NOT RUN (failed without starting; the tests it covers are unproven)",
};
const OUTPUT_CHARS = 4000;

function checkLine(c: ClassifiedCheck): string {
  const result = c.status === "new" ? `new check, ${c.passed ? "passed" : "FAILED"}` : CHECK_LABELS[c.status];
  return `- \`${c.command}\`: ${result} (${c.durationSec}s)`;
}

function checksSection(checks: ClassifiedCheck[] | undefined): string[] {
  if (!checks || checks.length === 0) return [];
  const failing = checks.filter(c => !c.passed).flatMap(c =>
    [``, `Output of \`${c.command}\` (last lines):`, "```", c.outputTail.slice(-OUTPUT_CHARS), "```"]);
  return [
    ``,
    `**Check results.** The runner already ran these on the worktree before and after the change, so you do not need to re-run them. You may run targeted commands to investigate a failure.`,
    ...checks.map(checkLine),
    ...failing,
  ];
}

function relatedSection(related: RelatedBranch[] | undefined, baseRef: string): string[] {
  if (!related || related.length === 0) return [];
  return [
    ``,
    ...related.map(r =>
      `Related ticket ${r.ticketId} was implemented earlier this session on branch ${r.branch}. Check that both sides of any shared contract agree: \`git diff ${baseRef}...${r.branch}\`.`),
  ];
}

export interface ReviewPromptExtras {
  checks?: ClassifiedCheck[];
  related?: RelatedBranch[];
  threads?: ThreadReport[];
}

function decisionsSection(report: AgentReport | undefined): string[] {
  const decisions = report?.decisions ?? [];
  if (decisions.length === 0) {
    return [
      ``,
      `The implementer's report lists no decisions. Pull any choice the ticket did not settle out of the Notes above and rule on each, with ids \`N1\`, \`N2\`, … in the order they appear in the Notes.`,
    ];
  }
  return [
    ``,
    `**Implementer's decisions the ticket did not settle: rule on each one.**`,
    ...decisions.map((d, i) => `- D${i + 1} (${d.file}): ${d.decision}`),
  ];
}

function finderPrompt(
  brief: TicketBrief, report: AgentReport | undefined, baseRef: string, extras: ReviewPromptExtras, decisions: string[],
): string {
  return [
    ...ticketSection(brief),
    `**The implementer's report (unverified claims: check them yourself):**`,
    ...reportSummary(report).map(l => `  ${l}`),
    ``,
    `**Base ref:** \`${baseRef}\``,
    `Inspect the change yourself with \`git diff ${baseRef}\` and \`git status --porcelain\` (untracked files are not in the diff; read them directly).`,
    ...checksSection(extras.checks),
    ...relatedSection(extras.related, baseRef),
    ...decisions,
    ``,
    `Review it now. Do not modify any file. End your final message with the ---REVIEW--- block.`,
  ].join("\n");
}

export function buildFinderPrompt(
  lens: ReviewLens, brief: TicketBrief, report: AgentReport | undefined, baseRef: string, extras: ReviewPromptExtras = {},
): string {
  return finderPrompt(
    brief, report, baseRef,
    { checks: extras.checks, related: lens === "reuse" ? extras.related : undefined },
    lens === "bugs" || lens === "codex" ? decisionsSection(report) : [],
  );
}

export function buildConfirmPrompt(
  brief: TicketBrief, report: AgentReport | undefined, baseRef: string, batch: ConfirmBatch, extras: ReviewPromptExtras = {},
): string {
  const listed = batch.candidates.map(c =>
    [
      `- id: ${c.id}`, `  lens: ${c.lens}`, `  kind: ${c.kind}`, `  severity: ${c.severity}`, `  confidence: ${c.confidence}`,
      `  data: ${c.data ? "yes" : "no"}`, `  file: ${c.file}`, `  issue: ${c.issue}`, `  suggestion: ${c.suggestion}`,
      ...(batch.groupedWith[c.id] ? [`  grouped_with: ${batch.groupedWith[c.id]}`] : []),
    ].join("\n"));
  const decisions = report?.decisions ?? [];
  return [
    ...ticketSection(brief),
    `**The implementer's report. Its notes and decisions are the implementer's own claims and choices, not ticket text:**`,
    ...reportSummary(report).map(l => `  ${l}`),
    ...(decisions.length > 0 ? [`  Decisions:`, ...decisions.map((d, i) => `  - D${i + 1} (${d.file}): ${d.decision}`)] : [`  Decisions: (none)`]),
    ``,
    `**Base ref:** \`${baseRef}\``,
    `Inspect the current change with \`git diff ${baseRef}\` and \`git status --porcelain\` (untracked files are not in the diff; read them directly).`,
    ...checksSection(extras.checks),
    ``,
    `These candidates were reported against the change:`,
    ``,
    ...listed,
    ``,
    `Check each one against the code. Do not modify any file. End your final message with the ---CONFIRM--- block.`,
  ].join("\n");
}

export function buildDedupePrompt(candidates: ReviewCandidate[]): string {
  const listed = candidates.map(c =>
    [`- id: ${c.id}`, `  lens: ${c.lens}`, `  kind: ${c.kind}`, `  file: ${c.file}`, `  issue: ${c.issue}`].join("\n"));
  return [
    `These candidates were reported against one change:`,
    ``,
    ...listed,
    ``,
    `Group the ones that report the same problem. End your final message with the ---DEDUPE--- block.`,
  ].join("\n");
}

export function buildFixPrompt(brief: TicketBrief, findings: ReviewFinding[], threads: ThreadReport[] = []): string {
  const listed = findings.map(f =>
    [`- id: ${f.id}`, `  severity: ${f.severity}`, `  file: ${f.file}`, ...(f.evidence ? [`  evidence: ${f.evidence}`] : []), `  issue: ${f.issue}`, `  suggestion: ${f.suggestion}`].join("\n"));
  return [
    ...ticketSection(brief),
    ...threadsLine(threads),
    `The change for this ticket is already in the worktree. These issues were found in it:`,
    ``,
    ...listed,
    ``,
    `Address every one of them as set out in the fix instructions, then end your final message with the ---REPORT--- block followed by the ---FIXES--- block.`,
  ].join("\n");
}

export interface FixScope { from: string; to: string; files: string }

export function buildFixReviewPrompt(
  brief: TicketBrief, baseRef: string, scope: FixScope, findings: ReviewFinding[], resolutions: FixResolution[], added: Decision[], extras: ReviewPromptExtras = {},
): string {
  const listed = findings.map(f => {
    const r = resolutions.find(x => x.id === f.id);
    return [
      `- id: ${f.id}`, `  severity: ${f.severity}`, `  file: ${f.file}`, `  issue: ${f.issue}`,
      `  fixer's status: ${r?.status ?? "not_fixed"}`, `  fixer says: ${r?.how ?? ""}`,
    ].join("\n");
  });
  const claimedIds = findings.filter(f => resolutions.find(x => x.id === f.id)?.status === "fixed").map(f => f.id);
  const changes = scope.from === scope.to
    ? [`The fixer changed no files.`]
    : [
      `The fixer's changes: \`git diff ${scope.from} ${scope.to}\`. Read a file as it was before the fix with \`git show ${scope.from}:<path>\`.`,
      ``,
      `Files the fixer changed:`,
      "```", scope.files.slice(0, OUTPUT_CHARS), "```",
    ];
  const decisions = added.length === 0 ? [] : [
    ``,
    `**Decisions the fixer added (claims, not facts):**`,
    ...added.map(d => `- (${d.file}): ${d.decision}`),
  ];
  return [
    ...ticketSection(brief),
    ...threadsLine(extras.threads ?? []),
    `**Base ref:** \`${baseRef}\``,
    `Inspect the current change with \`git diff ${baseRef}\` and \`git status --porcelain\` (untracked files are not in the diff; read them directly).`,
    ...checksSection(extras.checks),
    ``,
    ...changes,
    ``,
    `These issues were given to the fixer:`,
    ``,
    ...listed,
    ``,
    claimedIds.length === 0 ? `The fixer claims none of them is fixed.` : `The fixer claims these are fixed: ${claimedIds.join(", ")}.`,
    ...decisions,
    ``,
    `Check each claimed fix, then review the fixer's changes. Do not modify any file. End your final message with the ---FIXREVIEW--- block.`,
  ].join("\n");
}

export interface AgentReport {
  status: string; title: string; summary: string;
  filesCreated: string[]; filesModified: string[];
  tests: TestResult[]; verifyCommands: string[]; notes: string;
  followups: Followup[];
  decisions: Decision[];
  threads: ThreadReport[];
}

const VALID_STATUSES = ["done", "partial", "needs_review"];
const REPORT_START = "---REPORT---";
const REVIEW_START = "---REVIEW---";
const FIXES_START = "---FIXES---";
const FIX_REVIEW_START = "---FIXREVIEW---";
const CONFIRM_START = "---CONFIRM---";
const DEDUPE_START = "---DEDUPE---";
const BLOCK_END = "---";
const THREAD_VERDICTS: ThreadVerdict[] = ["fixed", "no_change", "needs_person"];
const THREAD_SEVERITIES: ThreadReport["severity"][] = ["low", "medium", "high"];
const SEVERITIES: Severity[] = ["blocker", "major", "minor"];

function unquote(value: string): string {
  const v = value.trim();
  const quoted = v.match(/^(["'])([\s\S]*)\1$/);
  if (!quoted) return v;
  return quoted[1] === '"' ? quoted[2].replace(/\\(["\\])/g, "$1") : quoted[2];
}

function groupByTopLevelKey(lines: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of lines) {
    const key = line.match(/^([a-z_]+):(.*)$/);
    if (key) {
      current = [key[2]];
      groups.set(key[1], current);
    } else if (current) {
      current.push(line);
    }
  }
  return groups;
}

function scalar(lines: string[] | undefined): string {
  if (!lines) return "";
  const [first, ...rest] = lines;
  const head = /^\s*[|>][+-]?\s*$/.test(first) ? "" : first.trim();
  const text = [head, ...rest.map(l => l.trim())].filter(l => l !== "").join(" ");
  return unquote(text);
}

function listItems(lines: string[] | undefined): string[] {
  if (!lines) return [];
  return lines
    .map(l => l.trim())
    .filter(l => l.startsWith("-"))
    .map(l => unquote(l.replace(/^-\s*/, "")))
    .filter(l => l !== "");
}

function parseTests(lines: string[] | undefined): TestResult[] {
  const tests: TestResult[] = [];
  let current: Partial<TestResult> | null = null;
  const flush = () => {
    if (current?.name) {
      tests.push({ name: current.name, file: current.file ?? "", result: current.result ?? "fail" });
    }
    current = null;
  };
  for (const raw of lines ?? []) {
    const line = raw.trim().replace(/^-\s*/, "");
    const field = line.match(/^(name|file|result):\s*(.*)$/);
    if (!field) continue;
    if (/^\s*-/.test(raw) && field[1] === "name") flush();
    current ??= {};
    const value = unquote(field[2]);
    if (field[1] === "name") current.name = value;
    else if (field[1] === "file") current.file = value;
    else current.result = value.toLowerCase() === "pass" ? "pass" : "fail";
  }
  flush();
  return tests;
}

function parseDecisions(lines: string[] | undefined): Decision[] {
  return parseRecords(lines, ["file", "decision"]).filter(r => r.decision).map(r => ({ file: r.file ?? "", decision: r.decision }));
}

function parseFollowups(lines: string[] | undefined): Followup[] {
  return parseRecords(lines, ["file", "note"]).filter(r => r.note).map(r => ({ file: r.file ?? "", note: r.note }));
}

export function extractBlock(output: string, marker: string): string[] {
  const lines = output.split(/\r?\n/);
  const startIdx = lines.map(l => l.trim()).lastIndexOf(marker);
  if (startIdx === -1) {
    throw new Error(`No ${marker} block found in agent output`);
  }
  const body = lines.slice(startIdx + 1);
  const endIdx = body.findIndex(l => l.trimEnd() === BLOCK_END);
  return endIdx === -1 ? body : body.slice(0, endIdx);
}

export function parseRecords(lines: string[] | undefined, fields: string[]): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  for (const raw of lines ?? []) {
    const field = raw.trim().replace(/^-\s*/, "").match(/^([a-z_]+):\s*(.*)$/);
    if (!field || !fields.includes(field[1])) continue;
    if (current === undefined || /^\s*-/.test(raw)) {
      current = {};
      records.push(current);
    }
    current[field[1]] = unquote(field[2]);
  }
  return records;
}

export interface FoundFinding extends ReviewFinding {
  confidence?: Confidence;
  decision?: string;
}

export interface ParsedRuling {
  id: string;
  ruling: Ruling;
  reason: string;
}

export interface ParsedReview {
  findings: FoundFinding[];
  risks: ReviewRisk[];
  rulings: ParsedRuling[];
}

const RULINGS: Ruling[] = ["accept", "finding", "risk"];
const VERDICTS: Verdict[] = ["confirmed", "duplicate", "ticket_conflict", "rejected"];
const isYes = (value: string | undefined): boolean => /^(yes|true)$/i.test(value ?? "");

function parseRisks(lines: string[] | undefined, marker: string): ReviewRisk[] {
  const body = (lines ?? []).map(l => l.trim()).filter(l => l !== "");
  if (body.length === 0 || body.join("") === "[]") return [];
  const records = parseRecords(lines, ["file", "risk", "data"]);
  const risks = records.filter(r => r.risk).map(r => ({ file: r.file ?? "", risk: r.risk, data: isYes(r.data) }));
  if (risks.length === 0) throw new Error(`Malformed risks list in ${marker} block`);
  return risks;
}

function parseFindings(lines: string[] | undefined): FoundFinding[] {
  return parseRecords(lines, ["id", "severity", "confidence", "decision", "file", "issue", "suggestion"])
    .filter(r => r.issue)
    .map((r, i): FoundFinding => ({
      id: r.id || `R${i + 1}`,
      severity: SEVERITIES.includes(r.severity as Severity) ? r.severity as Severity : "major",
      confidence: r.confidence === "suspected" ? "suspected" : "proven",
      ...(r.decision ? { decision: r.decision } : {}),
      file: r.file ?? "",
      issue: r.issue,
      suggestion: r.suggestion ?? "",
    }));
}

function parseResults(lines: string[] | undefined): VerifyResult[] {
  return parseRecords(lines, ["id", "status", "note"])
    .filter(r => r.id)
    .map(r => ({ id: r.id, status: r.status === "resolved" ? "resolved" : "unresolved", note: r.note ?? "" }));
}

export function parseReviewBlock(output: string): ParsedReview {
  const groups = groupByTopLevelKey(extractBlock(output, REVIEW_START));
  const findings = parseFindings(groups.get("findings"));
  const rulings = parseRecords(groups.get("rulings"), ["id", "ruling", "reason"])
    .filter(r => r.id)
    .map((r): ParsedRuling => ({ id: r.id, ruling: RULINGS.includes(r.ruling as Ruling) ? r.ruling as Ruling : "unruled", reason: r.reason ?? "" }));
  return { findings, risks: parseRisks(groups.get("risks"), REVIEW_START), rulings };
}

export function parseConfirmBlock(output: string): CandidateVerdict[] {
  return parseRecords(extractBlock(output, CONFIRM_START), ["id", "verdict", "duplicate_of", "severity", "data", "happens", "evidence", "code", "ticket", "change", "note"])
    .filter(r => r.id)
    .map((r): CandidateVerdict => ({
      id: r.id,
      verdict: VERDICTS.includes(r.verdict as Verdict) ? r.verdict as Verdict : "unproven",
      ...(r.duplicate_of ? { duplicateOf: r.duplicate_of } : {}),
      ...(SEVERITIES.includes(r.severity as Severity) ? { severity: r.severity as Severity } : {}),
      ...(r.data ? { data: isYes(r.data) } : {}),
      ...(r.happens ? { happens: !/^(no|false)$/i.test(r.happens) } : {}),
      ...(r.evidence ? { evidence: r.evidence } : {}),
      ...(r.code ? { code: r.code } : {}),
      ...(r.ticket ? { ticket: r.ticket } : {}),
      ...(r.change ? { change: r.change } : {}),
      note: r.note ?? "",
    }));
}

export interface DedupeGroup {
  keep: string;
  same: string[];
}

export function parseDedupeBlock(output: string): DedupeGroup[] {
  return parseRecords(extractBlock(output, DEDUPE_START), ["keep", "same"])
    .filter(r => r.keep)
    .map((r): DedupeGroup => ({ keep: r.keep, same: (r.same ?? "").split(/[\s,[\]]+/).filter(id => id !== "") }))
    .filter(g => g.same.length > 0);
}

export function parseFixesBlock(output: string): FixResolution[] {
  return parseRecords(extractBlock(output, FIXES_START), ["id", "status", "how"])
    .filter(r => r.id)
    .map(r => ({ id: r.id, status: r.status === "fixed" ? "fixed" : "not_fixed", how: r.how ?? "" }));
}

function parseThreads(lines: string[] | undefined): ThreadReport[] {
  return parseRecords(lines, ["id", "verdict", "severity", "reason", "reply"])
    .filter(r => /^\d+$/.test(r.id ?? "") && Number(r.id) > 0 && THREAD_VERDICTS.includes(r.verdict as ThreadVerdict))
    .map(r => ({
      id: Number(r.id),
      verdict: r.verdict as ThreadVerdict,
      severity: THREAD_SEVERITIES.includes(r.severity as ThreadReport["severity"]) ? r.severity as ThreadReport["severity"] : "medium",
      reason: r.reason ?? "",
      reply: r.reply ?? "",
    }));
}

export interface ParsedFixReview { results: VerifyResult[]; findings: FoundFinding[]; risks: ReviewRisk[] }

export function parseFixReviewBlock(output: string): ParsedFixReview {
  const groups = groupByTopLevelKey(extractBlock(output, FIX_REVIEW_START));
  return { results: parseResults(groups.get("results")), findings: parseFindings(groups.get("findings")), risks: parseRisks(groups.get("risks"), FIX_REVIEW_START) };
}

export function parseReportBlock(output: string): AgentReport {
  const groups = groupByTopLevelKey(extractBlock(output, REPORT_START));

  const status = scalar(groups.get("status")).toLowerCase();

  return {
    status: VALID_STATUSES.includes(status) ? status : "needs_review",
    title: scalar(groups.get("title")),
    summary: scalar(groups.get("summary")),
    filesCreated: listItems(groups.get("files_created")),
    filesModified: listItems(groups.get("files_modified")),
    tests: parseTests(groups.get("tests")),
    verifyCommands: listItems(groups.get("verify")),
    notes: scalar(groups.get("notes")),
    followups: parseFollowups(groups.get("followups")),
    decisions: parseDecisions(groups.get("decisions")),
    threads: parseThreads(groups.get("threads")),
  };
}

export interface ClaudeResult {
  success: boolean;
  rawOutput: string;
  report?: AgentReport;
  parseError?: string;
  failure?: string;
  abortReason?: string;
  usage?: RunUsage;
}

export const MAX_TURNS = 80;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const SAFETY_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const USAGE_CHECK_INTERVAL_MS = 10 * 60 * 1000;

export interface ToolProfile {
  permissionMode: string;
  allowedTools: string[];
  disallowedTools: string[];
  enforceAllowList?: boolean;
  tools?: string[];
  model?: string;
  effort?: Effort;
}

const NEVER_PUBLISH = ["Bash(git push *)", "Bash(git config *)", "Bash(git commit *)"];

const READ_ONLY_SHELL = ["Bash(grep *)", "Bash(rg *)", "Bash(find *)", "Bash(ls *)", "Bash(cat *)", "Bash(head *)", "Bash(tail *)", "Bash(wc *)"];

export const editProfile = (repo?: Pick<RepoConfig, "tools">): ToolProfile => ({
  permissionMode: "acceptEdits",
  allowedTools: ["Bash(git *)", ...(repo?.tools ?? []).flatMap(tool => [`Bash(${tool} *)`, `Bash(${tool})`]), ...READ_ONLY_SHELL],
  disallowedTools: NEVER_PUBLISH,
  model: runtimeSettings().implementationModel,
});

export const reviewProfile = (repo?: Pick<RepoConfig, "checks">): ToolProfile => ({
  permissionMode: "default",
  allowedTools: [
    "Read", "Grep", "Glob",
    "Bash(git diff *)", "Bash(git status*)", "Bash(git log *)", "Bash(git show *)",
    ...READ_ONLY_SHELL,
    ...new Set((repo?.checks ?? []).flatMap(c => c.command.split(/&&|\|\||;/).map(part => part.trim()).filter(Boolean)).map(part => `Bash(${part}*)`)),
  ],
  disallowedTools: [
    "Edit", "Write", "NotebookEdit",
    "Bash(git * --output*)", "Bash(find * -delete*)", "Bash(find * -exec*)",
    ...NEVER_PUBLISH,
  ],
  enforceAllowList: true,
  model: runtimeSettings().reviewModel,
});

export const dedupeProfile = (): ToolProfile => ({
  permissionMode: "default",
  allowedTools: [],
  disallowedTools: ["Edit", "Write", "NotebookEdit", ...NEVER_PUBLISH],
  enforceAllowList: true,
  tools: [],
  model: runtimeSettings().dedupeModel,
  effort: "low",
});

export const POSTMORTEM_PROFILE: ToolProfile = {
  permissionMode: "default",
  allowedTools: [
    "Read", "Grep", "Glob",
    "Bash(git log *)", "Bash(git diff *)", "Bash(git show *)",
    "Bash(grep *)", "Bash(rg *)", "Bash(ls *)", "Bash(cat *)", "Bash(head *)", "Bash(tail *)", "Bash(wc *)",
  ],
  disallowedTools: ["Edit", "Write", "NotebookEdit", "Bash(git * --output*)", ...NEVER_PUBLISH],
  enforceAllowList: true,
};

export const prepProfile = (): ToolProfile => ({
  permissionMode: "dontAsk",
  tools: ["Read", "Grep", "Glob"],
  allowedTools: ["Read", "Grep", "Glob"],
  disallowedTools: ["Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch"],
  enforceAllowList: true,
  model: runtimeSettings().implementationModel,
});

export function buildClaudeArgs(operatingInstructions: string, profile: ToolProfile = editProfile(), addDirs: string[] = []): string[] {
  return [
    "-p",
    "--output-format", "json",
    "--max-turns", String(MAX_TURNS),
    ...(profile.model ? ["--model", profile.model] : []),
    "--effort", profile.effort ?? runtimeSettings().claudeEffort,
    ...(profile.tools ? ["--tools", profile.tools.join(",")] : []),
    "--permission-mode", profile.permissionMode,
    ...(profile.allowedTools.length > 0 ? ["--allowedTools", profile.allowedTools.join(",")] : []),
    "--disallowedTools", profile.disallowedTools.join(","),
    "--append-system-prompt", operatingInstructions,
    ...addDirs.flatMap(dir => ["--add-dir", dir]),
  ];
}

function withEnforcedAllowList(settings: string): string {
  const parsed = JSON.parse(settings);
  return JSON.stringify({ ...parsed, sandbox: { ...parsed.sandbox, autoAllowBashIfSandboxed: false } });
}

export function agentRunArgs(base: string[], settings: string, profile: ToolProfile = editProfile()): string[] {
  return profile.enforceAllowList
    ? [...base, "--settings", withEnforcedAllowList(settings), "--strict-mcp-config", "--setting-sources", "project"]
    : [...base, "--settings", settings, "--strict-mcp-config", "--setting-sources", "user"];
}

export interface RunAgentOptions {
  shouldAbort?: () => string | undefined;
  shouldPause?: () => string | undefined;
  waitForSession?: () => Promise<void>;
  checkIntervalMs?: number;
  env: NodeJS.ProcessEnv;
  settings: string;
  repo?: RepoConfig;
  instructions?: string;
}

export interface ClaudeRun {
  stdout: string;
  rawOutput: string;
  failure?: string;
  abortReason?: string;
  usage?: RunUsage;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function usageOf(parsed: any): RunUsage {
  const u = parsed.usage ?? {};
  return {
    inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens),
    cacheReadTokens: count(u.cache_read_input_tokens), cacheCreationTokens: count(u.cache_creation_input_tokens),
    costUsd: count(parsed.total_cost_usd), turns: count(parsed.num_turns), durationMs: count(parsed.duration_ms),
    models: Object.keys(parsed.modelUsage ?? {}),
  };
}

export function parseRunOutput(stdout: string): { text: string; usage?: RunUsage; subtype?: string; error?: string } {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { text: stdout };
  }
  if (typeof parsed?.result !== "string") return { text: stdout };
  return { text: parsed.result, usage: usageOf(parsed), subtype: parsed.subtype, error: parsed.errors?.[0] };
}

export const TURN_LIMIT_WRAP_UP = "Turn limit reached. Stop work and write the ---REPORT--- block now, status partial, listing what remains in notes.";
const WRAP_UP_MAX_TURNS = 5;

export const MAX_RESUMES = 2;
export const RESUME_PROMPT = "You were paused because of a usage limit. Continue the task from where you stopped and end with the required output block.";

export interface Attempt { proc: WatchdogResult; paused?: string }

export const sessionArgs = (id: string, resume: boolean): string[] => (resume ? ["--resume", id] : ["--session-id", id]);

export async function runResumable(
  attempt: (resume: boolean) => Promise<Attempt>,
  opts: Pick<RunAgentOptions, "shouldAbort" | "waitForSession">,
): Promise<{ attempts: Attempt[]; stopReason?: string }> {
  const attempts = [await attempt(false)];
  for (let resumes = 0; attempts[attempts.length - 1].paused && opts.waitForSession && resumes < MAX_RESUMES; resumes++) {
    await opts.waitForSession();
    const stopReason = opts.shouldAbort?.();
    if (stopReason) return { attempts, stopReason };
    attempts.push(await attempt(true));
  }
  return { attempts, stopReason: attempts[attempts.length - 1].paused };
}

export function sumUsage(usages: (RunUsage | undefined)[]): RunUsage | undefined {
  const present = usages.filter((u): u is RunUsage => u !== undefined);
  if (present.length === 0) return undefined;
  const sum = (key: Exclude<keyof RunUsage, "models">) => present.reduce((total, u) => total + u[key], 0);
  return {
    inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"),
    cacheReadTokens: sum("cacheReadTokens"), cacheCreationTokens: sum("cacheCreationTokens"),
    costUsd: sum("costUsd"), turns: sum("turns"), durationMs: sum("durationMs"),
    models: [...new Set(present.flatMap(u => u.models))],
  };
}

export function pauseAfterExit(
  proc: WatchdogResult, killedBy: string | undefined, opts: Pick<RunAgentOptions, "shouldAbort" | "shouldPause">,
): string | undefined {
  if (killedBy && proc.abortReason === killedBy) return killedBy;
  if (proc.abortReason || proc.error || proc.status === 0) return undefined;
  return opts.shouldAbort?.() ? undefined : opts.shouldPause?.();
}

export async function execClaude(
  worktreePath: string, prompt: string, systemPrompt: string, profile: ToolProfile, options: RunAgentOptions, addDirs: string[] = [], wrapUp?: string,
): Promise<ClaudeRun> {
  const baseArgs = agentRunArgs(buildClaudeArgs(systemPrompt, profile, addDirs), options.settings, profile);
  const sessionId = randomUUID();
  const attempt = async (resume: boolean): Promise<Attempt> => {
    let pauseReason: string | undefined;
    const proc = await runWithWatchdog("claude", [...baseArgs, ...sessionArgs(sessionId, resume)], {
      cwd: worktreePath,
      input: resume ? RESUME_PROMPT : prompt,
      env: options.env,
      timeoutMs: SAFETY_TIMEOUT_MS,
      checkIntervalMs: options.checkIntervalMs ?? USAGE_CHECK_INTERVAL_MS,
      shouldAbort: () => options.shouldAbort?.() ?? (pauseReason = options.shouldPause?.()),
    });
    return { proc, paused: pauseAfterExit(proc, pauseReason, options) };
  };
  const { attempts, stopReason } = await runResumable(attempt, options);

  const hitTurnLimit = parseRunOutput(attempts[attempts.length - 1].proc.stdout).subtype === "error_max_turns";
  if (wrapUp && hitTurnLimit && !stopReason) {
    const proc = await runWithWatchdog("claude", [...withFlagValue(baseArgs, "--max-turns", String(WRAP_UP_MAX_TURNS)), ...sessionArgs(sessionId, true)], {
      cwd: worktreePath, input: wrapUp, env: options.env, timeoutMs: SAFETY_TIMEOUT_MS,
      checkIntervalMs: options.checkIntervalMs ?? USAGE_CHECK_INTERVAL_MS, shouldAbort: options.shouldAbort,
    });
    attempts.push({ proc });
  }

  const last = attempts[attempts.length - 1].proc;
  const abortReason = stopReason ?? last.abortReason;
  const parsed = attempts.map(a => parseRunOutput(a.proc.stdout));
  const reason = parsed[parsed.length - 1].error;
  const failure = last.error
    ? `claude failed to run: ${last.error.message}`
    : abortReason
      ? `claude stopped: ${abortReason}`
      : last.status !== 0
      ? reason
        ? `claude failed: ${reason}`
        : `claude exited with status ${last.status}${last.signal ? ` (${last.signal})` : ""}`
      : undefined;
  const text = parsed[parsed.length - 1].text;
  const rawOutput = [...parsed.flatMap((p, i) => [p.text, attempts[i].proc.stderr]), failure ?? ""].filter(Boolean).join("\n");
  return { stdout: text, rawOutput, failure, abortReason, usage: sumUsage(parsed.map(p => p.usage)) };
}

const STEP_MAX_TURNS = 40;
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
const STEP_CHECK_INTERVAL_MS = 1000;
const STDERR_TAIL_CHARS = 2000;

export interface ToolUse { name?: string; input?: Record<string, unknown> }

export type StructuredStepResult =
  | { ok: true; output: unknown; sessionId: string; usage: RunUsage }
  | { ok: false; error: string };

export interface StructuredStepOptions {
  root: string;
  cwd: string;
  addDirs: string[];
  prompt: string;
  systemPrompt: string;
  schema: unknown;
  resumeId?: string;
  onActivity: (text: string) => void;
  onSpawn?: (pid: number) => void;
  signal?: AbortSignal;
}

const withFlagValue = (args: string[], flag: string, value: string): string[] => args.map((a, i) => (args[i - 1] === flag ? value : a));

function relativeTo(cwd: string, p: string): string {
  const rel = path.relative(cwd, p);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

export function activityText(toolUse: ToolUse, cwd: string): string {
  const input = toolUse.input ?? {};
  const where = typeof input.path === "string" ? relativeTo(cwd, input.path) : undefined;
  switch (toolUse.name) {
    case "Read": return `Read ${relativeTo(cwd, String(input.file_path ?? ""))}`;
    case "Grep": return `Grep "${input.pattern}"${where ? ` in ${where}` : ""}`;
    case "Glob": return `Glob ${input.pattern}${where ? ` in ${where}` : ""}`;
    default: return String(toolUse.name);
  }
}

export async function runStructuredStep(opts: StructuredStepOptions): Promise<StructuredStepResult> {
  const token = envLookup([path.join(opts.root, ".env")])(CLAUDE_TOKEN);
  if (!token) return { ok: false, error: `${CLAUDE_TOKEN} isn't set in the root .env` };
  const profile = prepProfile();
  const settings = buildAgentSettings({ network: [], allowLocalBinding: false }, opts.root, { secretFiles: projectEnvFiles(path.join(opts.root, "projects")) });
  const base = withFlagValue(withFlagValue(buildClaudeArgs(opts.systemPrompt, profile, opts.addDirs), "--output-format", "stream-json"), "--max-turns", String(STEP_MAX_TURNS));
  const args = [
    ...agentRunArgs(base, settings, profile), "--verbose", "--json-schema", JSON.stringify(opts.schema),
    ...sessionArgs(opts.resumeId ?? randomUUID(), opts.resumeId !== undefined),
  ];
  let final: any;
  const onStdoutLine = (line: string) => {
    let event: any;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type === "result") final = event;
    else if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) if (block?.type === "tool_use") opts.onActivity(activityText(block, opts.cwd));
    }
  };
  const proc = await runWithWatchdog("claude", args, {
    cwd: opts.cwd, input: opts.prompt, env: agentEnv({ ...process.env, [CLAUDE_TOKEN]: token }),
    timeoutMs: STEP_TIMEOUT_MS, checkIntervalMs: STEP_CHECK_INTERVAL_MS,
    onStdoutLine, onSpawn: opts.onSpawn, signal: opts.signal,
  });
  const stderr = proc.stderr.slice(-STDERR_TAIL_CHARS);
  const fail = (reason: string): StructuredStepResult => ({ ok: false, error: [reason, stderr].filter(Boolean).join("\n") });
  if (proc.error) return fail(`claude failed to run: ${proc.error.message}`);
  if (proc.abortReason) return fail(`claude stopped: ${proc.abortReason}`);
  if (proc.status !== 0) return fail(`claude exited with status ${proc.status}`);
  if (typeof final?.subtype === "string" && final.subtype.startsWith("error_")) return fail(`claude failed: ${final.subtype}`);
  if (final?.structured_output === undefined) return fail("claude returned no structured output");
  return { ok: true, output: final.structured_output, sessionId: String(final.session_id), usage: usageOf(final) };
}

export function parseOrError<T>(stdout: string, failure: string | undefined, parse: (output: string) => T): { value?: T; error?: string } {
  try {
    return { value: parse(stdout) };
  } catch (e) {
    return { error: failure ? `${failure}; ${(e as Error).message}` : (e as Error).message };
  }
}

export async function runAgent(
  worktreePath: string,
  ticketId: string,
  ticketName: string,
  context: string[],
  linearDesc: string,
  linearComments: IssueComment[],
  linearUrl: string,
  linearState: string,
  dryRun: boolean,
  options: RunAgentOptions,
  prComments?: boolean,
): Promise<ClaudeResult> {
  const prompt = buildPrompt({ ticketId, ticketName, context, linearDesc, linearComments, linearUrl, state: linearState, prComments });

  if (dryRun) {
    console.log(`  [dry-run] Would run: claude ${buildClaudeArgs("<instructions>").slice(0, -2).join(" ")} (in ${worktreePath})`);
    console.log(`  [dry-run] Prompt:\n${prompt.slice(0, 500)}...`);
    return { success: true, rawOutput: "", report: {
      status: "done", title: "", summary: "dry run", filesCreated: [], filesModified: [],
      tests: [], verifyCommands: [], notes: "dry run – no changes", followups: [], decisions: [], threads: [],
    }};
  }

  if (options.instructions === undefined) throw new Error("instructions missing");
  const run = await execClaude(worktreePath, prompt, options.instructions, editProfile(options.repo), options, [], TURN_LIMIT_WRAP_UP);
  const { value: report, error: parseError } = parseOrError(run.stdout, run.failure, parseReportBlock);
  return { success: run.failure === undefined, rawOutput: run.rawOutput, report, parseError, failure: run.failure, abortReason: run.abortReason, usage: run.usage };
}

export interface ReviewRunResult {
  success: boolean;
  rawOutput: string;
  findings?: FoundFinding[];
  risks?: ReviewRisk[];
  rulings?: ParsedRuling[];
  parseError?: string;
  failure?: string;
  abortReason?: string;
  usage?: RunUsage;
  usageLimited?: boolean;
  skipReason?: string;
}

const layered = (...files: string[]): string => files.map(f => readFileSync(f, "utf-8")).join(LAYER_SEPARATOR);

export const finderSystemPrompt = (lens: ReviewLens): string => layered(REVIEW_MD, lensMd(lens));
export const confirmSystemPrompt = (): string => layered(REVIEW_MD, CONFIRM_MD);
export const dedupeSystemPrompt = (): string => readFileSync(DEDUPE_MD, "utf-8");
export const fixReviewSystemPrompt = (): string => layered(REVIEW_MD, FIX_REVIEW_MD);

async function execFinder(worktreePath: string, prompt: string, systemPrompt: string, options: RunAgentOptions): Promise<ReviewRunResult> {
  const run = await execClaude(worktreePath, prompt, systemPrompt, reviewProfile(options.repo), options);
  const { value: parsed, error: parseError } = parseOrError(run.stdout, run.failure, parseReviewBlock);
  return { success: run.failure === undefined, rawOutput: run.rawOutput, findings: parsed?.findings, risks: parsed?.risks, rulings: parsed?.rulings, parseError, failure: run.failure, abortReason: run.abortReason, usage: run.usage };
}

export async function runFinder(
  worktreePath: string, lens: ReviewLens, brief: TicketBrief, report: AgentReport | undefined, baseRef: string, options: RunAgentOptions,
  extras: ReviewPromptExtras = {},
): Promise<ReviewRunResult> {
  return execFinder(worktreePath, buildFinderPrompt(lens, brief, report, baseRef, extras), finderSystemPrompt(lens), options);
}

export interface FixRunResult extends ClaudeResult {
  fixes?: FixResolution[];
  fixesError?: string;
}

export async function runFix(
  worktreePath: string, brief: TicketBrief, findings: ReviewFinding[], options: RunAgentOptions, threads: ThreadReport[] = [],
): Promise<FixRunResult> {
  const prompt = buildFixPrompt(brief, findings, threads);
  if (options.instructions === undefined) throw new Error("instructions missing");
  const systemPrompt = [options.instructions, readFileSync(FIX_MD, "utf-8")].join("\n\n---\n\n");
  const run = await execClaude(worktreePath, prompt, systemPrompt, editProfile(options.repo), options);
  const parsedReport = parseOrError(run.stdout, run.failure, parseReportBlock);
  const parsedFixes = parseOrError(run.stdout, run.failure, parseFixesBlock);
  return {
    success: run.failure === undefined, rawOutput: run.rawOutput,
    report: parsedReport.value, parseError: parsedReport.error,
    fixes: parsedFixes.value, fixesError: parsedFixes.error,
    failure: run.failure, abortReason: run.abortReason, usage: run.usage,
  };
}

export interface FixReviewRunResult {
  success: boolean;
  rawOutput: string;
  results?: VerifyResult[];
  findings?: FoundFinding[];
  risks?: ReviewRisk[];
  parseError?: string;
  failure?: string;
  abortReason?: string;
  usage?: RunUsage;
}

export async function runFixReview(
  worktreePath: string, brief: TicketBrief, baseRef: string, scope: FixScope, findings: ReviewFinding[], resolutions: FixResolution[], added: Decision[], options: RunAgentOptions,
  extras: ReviewPromptExtras = {},
): Promise<FixReviewRunResult> {
  const prompt = buildFixReviewPrompt(brief, baseRef, scope, findings, resolutions, added, extras);
  const run = await execClaude(worktreePath, prompt, fixReviewSystemPrompt(), reviewProfile(options.repo), options);
  const { value: parsed, error: parseError } = parseOrError(run.stdout, run.failure, parseFixReviewBlock);
  return { success: run.failure === undefined, rawOutput: run.rawOutput, results: parsed?.results, findings: parsed?.findings, risks: parsed?.risks, parseError, failure: run.failure, abortReason: run.abortReason, usage: run.usage };
}

export interface ConfirmRunResult {
  success: boolean;
  rawOutput: string;
  verdicts?: CandidateVerdict[];
  parseError?: string;
  failure?: string;
  abortReason?: string;
  usage?: RunUsage;
}

export async function runConfirm(
  worktreePath: string, brief: TicketBrief, report: AgentReport | undefined, baseRef: string, batch: ConfirmBatch, options: RunAgentOptions,
  extras: ReviewPromptExtras = {},
): Promise<ConfirmRunResult> {
  const prompt = buildConfirmPrompt(brief, report, baseRef, batch, extras);
  const run = await execClaude(worktreePath, prompt, confirmSystemPrompt(), reviewProfile(options.repo), options);
  const { value: verdicts, error: parseError } = parseOrError(run.stdout, run.failure, parseConfirmBlock);
  return { success: run.failure === undefined, rawOutput: run.rawOutput, verdicts, parseError, failure: run.failure, abortReason: run.abortReason, usage: run.usage };
}

export interface DedupeRunResult {
  success: boolean;
  rawOutput: string;
  groups?: DedupeGroup[];
  parseError?: string;
  failure?: string;
  abortReason?: string;
  usage?: RunUsage;
}

export async function runDedupe(worktreePath: string, candidates: ReviewCandidate[], options: RunAgentOptions): Promise<DedupeRunResult> {
  const run = await execClaude(worktreePath, buildDedupePrompt(candidates), dedupeSystemPrompt(), dedupeProfile(), options);
  const { value: groups, error: parseError } = parseOrError(run.stdout, run.failure, parseDedupeBlock);
  return { success: run.failure === undefined, rawOutput: run.rawOutput, groups, parseError, failure: run.failure, abortReason: run.abortReason, usage: run.usage };
}
