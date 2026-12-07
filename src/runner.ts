import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { REVIEW_LENSES, lensStage, roundStage, type Ticket, type TicketResult, type SessionResult, type SessionPostmortem, type NightBudget, type RunUsage, type PrCommentWork, type ThreadReport } from "./types.js";
import { archiveTickets, loadAllowance } from "./tickets.js";
import { loadQueue, QUEUE_FILE, type QueueRepos } from "./queue.js";
import { createProjectSwitcher, nightOrder, type PrWrites, type ProjectContext } from "./night.js";
import { nightlyAllowancePercent, resolveAllowance, startNightBudget, closedBudget, checkGate, budgetGateMessage, formatUsageAttempts, sessionAbortReason, snapshotUsage, UsageUnavailableError, waitForSessionCapacity } from "./budget.js";
import { createIssueTracker, type Issue, type IssueComment, type IssueTracker, type WorkflowStep } from "./issue-tracker.js";
import { openCodexBudget, readCodexUsage, runCodexFinder, runCodexLens } from "./codex.js";
import { runAgent, runConfirm, runDedupe, runFinder, runFix, runFixReview, type TicketBrief } from "./claude.js";
import { readCited, ticketText } from "./confirm.js";
import { GENERIC_AGENTS_MD } from "./instructions.js";
import { agentEnv, buildAgentSettings, CLAUDE_TOKEN } from "./agent-env.js";
import { getEnv, useProjectEnv } from "./env.js";
import { createPrHost, type PrHost } from "./pr-host.js";
import { parseRunArgs, RUN_USAGE, type RunArgs } from "./args.js";
import { listProjects, loadAllProjects, loadProject, NIGHT_DIR_NAME, projectEnvFiles, type Project } from "./project.js";
import { deriveOutcome, reviewMove } from "./status.js";
import { findOpenTicketPr, commitSubject, prContent, prAction, type ExistingPr, type PRResult, type PrContent } from "./pr.js";
import { applyThreadActions, planThreadActions, sweepPrComments, type SweepResult } from "./pr-comments.js";
import { loadPrCommentState, prKey, pruneClosed, savePrCommentState, type PrCommentState } from "./pr-comment-state.js";
import { fixFailingChecks, type CiFixOutcome } from "./ci-fix.js";
import { mergeFixReport, reviewAndFix, type ReviewStageOutcome } from "./review.js";
import { reportBase, REPORTS_DIR, writeReport } from "./report.js";
import { heartbeatFile, startHeartbeat } from "./heartbeat.js";
import { statePaths, writeJsonAtomic } from "./state.js";
import { nightRecord, writeNightRecord } from "./night-record.js";
import { postmortemMarkdown, postmortemSkipReason, runPostmortem, sessionLogData, type UsageGate } from "./postmortem.js";
import { classifyChecks, regressionFindings, repoCheckCommands, runChecks, type CheckCommand, type CheckResult, type ClassifiedCheck } from "./checks.js";
import { relatedTickets, type ProcessedTicket, type PushedBranch } from "./related.js";
import { stackDecision, stackedContext } from "./stack.js";
import { devEnvDir, startDevEnvToken } from "./dev-env.js";
import { startTestDb } from "./test-db.js";
import { localDate } from "./time.js";
import { runtimeSettings } from "./settings.js";
import { createWorktree, ticketBranchName, branchDiff, commitWorktree, excludedPathsInBranch, fixWipBranch, hasChangesVsBase, markWorktree, restoreWorktree, reviewDiff, treeDiff, worktreePath, worktreeSnapshot, worktreeTree, type Worktree } from "./worktree.js";

const ROOT = path.resolve(import.meta.dirname, "..");
let logsDir = path.join(ROOT, "logs");

function log(msg: string) {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try {
    mkdirSync(logsDir, { recursive: true });
    const today = localDate();
    appendFileSync(path.join(logsDir, `nightshift-${today}.log`), line + "\n");
  } catch { /* best effort */ }
}

function waitForSession(): Promise<void> {
  return waitForSessionCapacity({
    snapshot: () => snapshotUsage(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log,
    now: Date.now,
  });
}

function logUsageFailure(e: unknown, prefix = "") {
  if (!(e instanceof UsageUnavailableError)) return;
  for (const line of formatUsageAttempts(e.attempts)) log(`${prefix}${line}`);
}

function errorMessage(e: unknown): string {
  const err = e as { stderr?: string | Buffer; message?: string };
  const stderr = err.stderr?.toString().trim();
  return stderr ? `${err.message}\n${stderr}` : (err.message ?? String(e));
}

function placeholderResult(ticket: Ticket, status: TicketResult["status"], summary: string, branchPrefix: string | undefined): TicketResult {
  return {
    ticket, issue: null, status, summary,
    filesCreated: [], filesModified: [], tests: [],
    verifyCommands: [], notes: "", followups: [],
    worktreePath: "", branch: ticketBranchName(branchPrefix, ticket.id, ticket.name), durationSec: 0,
  };
}

function applyPipelineStatus(result: TicketResult, pr: PRResult): void {
  result.prUrl = pr.url;
  result.prId = pr.prId;
  result.pipelineStatus = pr.pipelineStatus;
  log(`  PR #${pr.prId}: ${pr.url} (pipelines: ${pr.pipelineStatus})`);

  if (pr.pipelineStatus === "unknown") {
    result.status = "needs_review";
    result.notes = [result.notes, pr.unknownReason ? `CI status unknown: ${pr.unknownReason}.` : "CI status unknown after waiting (timed out or no policies)."].filter(Boolean).join(" | ");
  }
}

async function openPullRequest(prHost: PrHost, result: TicketResult, baseBranch: string, stackedOn?: PrContent["stackedOn"]): Promise<PRResult> {
  const { branch, worktreePath } = result;
  log(`  Pushing ${branch} and opening PR into ${baseBranch}`);
  const pr = await prHost.openPr({ ...prContent(result), stackedOn }, branch, baseBranch, worktreePath, { log });
  applyPipelineStatus(result, pr);
  return pr;
}

async function updatePullRequest(prHost: PrHost, result: TicketResult, existing: ExistingPr): Promise<PRResult> {
  const { branch, worktreePath } = result;
  log(`  Pushing ${branch} to existing PR #${existing.prId} branch ${existing.sourceBranch}`);
  let pr: PRResult;
  try {
    pr = await prHost.updatePr(existing, branch, worktreePath, { log });
  } catch (e) {
    result.notes = [result.notes, `Updating PR #${existing.prId} failed before or during push to ${existing.sourceBranch}: ${errorMessage(e).split("\n")[0]}; this run's work is on local ${branch}.`].filter(Boolean).join(" | ");
    throw e;
  }
  result.branch = existing.sourceBranch;
  result.notes = [result.notes, `Updated existing PR #${existing.prId}.`].filter(Boolean).join(" | ");
  applyPipelineStatus(result, pr);
  return pr;
}

function settleCi(result: TicketResult, fix: CiFixOutcome): void {
  const { pr, attempts, stopped, agentStatus } = fix;
  applyPipelineStatus(result, pr);
  result.notes = [result.notes, ...fix.notes].filter(Boolean).join(" | ");
  const attemptsNote = `${attempts} CI fix attempt(s)`;
  if (pr.pipelineStatus === "failed") {
    const names = pr.failedChecks.map(c => c.name).join(", ");
    const why = stopped === "exhausted" ? "" : `; stopped: ${stopped}`;
    result.status = "needs_review";
    result.notes = [result.notes, `Required checks still failing on PR #${pr.prId}: ${names} after ${attemptsNote}${why}.`].filter(Boolean).join(" | ");
  } else if (pr.pipelineStatus === "succeeded" && attempts > 0) {
    if (agentStatus === "needs_review") result.status = "needs_review";
    result.notes = [result.notes, `Required checks passed after ${attemptsNote}.`].filter(Boolean).join(" | ");
  } else if (attempts > 0) {
    result.notes = [result.notes, `After ${attemptsNote}: CI status unknown.`].filter(Boolean).join(" | ");
  }
}

function holdForAutoComplete(result: TicketResult, existing: ExistingPr): void {
  log(`  Not pushing ${result.branch}: PR #${existing.prId} has auto-complete set`);
  result.status = "needs_review";
  result.notes = [result.notes, `PR #${existing.prId} has auto-complete set; not pushing agent commits to it.`].filter(Boolean).join(" | ");
}

async function moveIssue(tracker: IssueTracker, issue: Issue, target: WorkflowStep | undefined): Promise<void> {
  if (!target) return;
  try {
    await tracker.moveIssue(issue, target);
    log(`  Linear: moved ${issue.identifier} to ${target.name}`);
  } catch (e) {
    log(`  Linear: could not move ${issue.identifier} to ${target.name}: ${(e as Error).message}`);
  }
}

function saveLog(name: string, text: string): void {
  try {
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(path.join(logsDir, name), text, "utf-8");
  } catch (e) {
    log(`  Could not save ${name}: ${(e as Error).message}`);
  }
}

function weeklyGate(budgetRef: { current: NightBudget }, when: string): string | undefined {
  try {
    budgetRef.current = checkGate(budgetRef.current, 1);
  } catch (e) {
    log(`  Mid-ticket usage check failed: ${(e as Error).message}`);
    logUsageFailure(e, "    ");
    return undefined;
  }
  return budgetRef.current.gateHit
    ? `budget cap reached ${when} (${budgetRef.current.currentPct}% ≥ ${budgetRef.current.capPct}%)`
    : undefined;
}

function applyReviewStage(result: TicketResult, stage: ReviewStageOutcome): void {
  result.review = stage.review;
  result.notes = [result.notes, ...stage.notes].filter(Boolean).join(" | ");
  if (stage.needsReview) result.status = "needs_review";
  for (const report of stage.fixReports) Object.assign(result, mergeFixReport({ ...result, title: result.title ?? "" }, report));
}

async function lookUpExistingPr(prHost: PrHost, expectedBranch: string, repoPath: string): Promise<ExistingPr | null> {
  try {
    const existing = await findOpenTicketPr(prHost, expectedBranch, repoPath);
    if (existing) log(`  Continuing PR #${existing.prId} (${existing.sourceBranch} → ${existing.targetBranch})`);
    return existing;
  } catch (e) {
    log(`  Could not look up existing PRs: ${errorMessage(e)}; a new PR will be opened if needed`);
    return null;
  }
}

const continuingPrContext = (prId: number) =>
  `This ticket already has open PR #${prId} from an earlier run. The worktree contains that work; continue from it instead of starting over.`;

const checksContext = (commands: CheckCommand[]) =>
  `The runner runs these checks before and after your change, and CI is expected to run them too:\n${commands.map(c => `- ${c.name}: ${c.command}${c.cwd ? ` (in ${c.cwd})` : ""}`).join("\n")}`;

async function runLoggedChecks(label: string, cwd: string, commands: CheckCommand[]): Promise<CheckResult[]> {
  log(`  Running checks ${label}`);
  const results = await runChecks(cwd, commands, agentEnv(process.env));
  const failed = results.filter(r => !r.passed).map(r => r.command);
  log(`  Checks ${label}: ${results.length - failed.length}/${results.length} passed${failed.length > 0 ? `; failing: ${failed.join(", ")}` : ""}`);
  return results;
}

const checkRecords = (checks: ClassifiedCheck[]): TicketResult["checks"] =>
  checks.map(({ outputTail: _tail, ...record }) => record);


const shortHead = (cwd: string): string | undefined => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf-8" }).trim();
  } catch {
    return undefined;
  }
};

const LOWERING_END_STATES = ["needs_person", "retry", "gave_up"];

async function settlePrThreads(
  prHost: PrHost, ticketResult: TicketResult, work: PrCommentWork, input: { reports: ThreadReport[]; pushed: boolean; verified: boolean; changed: boolean },
  writes: PrWrites, dryRun: boolean,
): Promise<void> {
  try {
    const known = new Set(work.threads.map(t => t.id));
    for (const r of input.reports.filter(r => !known.has(r.id))) log(`  Ignoring a verdict for unknown thread ${r.id}`);
    const outcomes = await applyThreadActions(planThreadActions({ threads: work.threads, ...input }), {
      prId: work.pr.prId,
      shortSha: input.pushed && !dryRun ? shortHead(ticketResult.worktreePath) : undefined,
      records: (writes.state[prKey(work.repoName, work.pr.prId)] ??= {}),
      save: () => savePrCommentState(writes.file, writes.state),
      postReply: (threadId, parentCommentId, content) => prHost.replyToThread(work.repoName, work.pr.prId, threadId, parentCommentId, content),
      resolve: threadId => prHost.resolveThread(work.repoName, work.pr.prId, threadId),
      writesBlocked: writes.blocked,
      now: () => new Date().toISOString(),
      dryRun,
      log,
    });
    ticketResult.prComments = outcomes;
    if (ticketResult.status === "done" && outcomes.some(o => LOWERING_END_STATES.includes(o.endState) || o.replyError)) ticketResult.status = "partial";
  } catch (e) {
    const message = errorMessage(e);
    log(`  Settling PR threads failed for ${ticketResult.ticket.id}: ${message}`);
    ticketResult.status = "needs_review";
    ticketResult.notes = [ticketResult.notes, `Settling PR threads failed: ${message}`].filter(Boolean).join(" | ");
  }
}

async function processTicket(
  ticket: Ticket, project: Project, prHost: PrHost, tracker: IssueTracker, branchPrefix: string | undefined, instructions: string, dryRun: boolean,
  budgetRef: { current: NightBudget }, codexBudgetRef: { current: NightBudget }, processed: Map<string, ProcessedTicket>,
  prWrites: PrWrites,
): Promise<TicketResult> {
  const { id: ticketId, name: ticketName, context, repo } = ticket;
  const repoConfig = project.repos[repo];
  const repoPath = repoConfig.path;
  const startTime = Date.now();
  const stack = stackDecision(ticket, processed);
  if (stack.kind === "skip") {
    log(`  ${ticketId}: ${stack.reason}`);
    return placeholderResult(ticket, "skipped", stack.reason, branchPrefix);
  }
  const parent = stack.kind === "stacked" ? stack.parent : undefined;
  const plannedPath = worktreePath(repoPath, ticketId);
  let wt: Worktree = {
    wtPath: plannedPath, branch: ticketBranchName(branchPrefix, ticketId, ticketName), baseRef: "origin/main", baseBranch: "main", startedFromPr: false,
  };

  log(`\n── [${project.name}] Ticket ${ticketId} – ${ticketName} [${repo}] ──`);

  let issue: Issue | null = null;
  let linearDesc = "", linearUrl = "", linearState = "";
  let linearComments: IssueComment[] = [];
  try {
    issue = await tracker.getIssue(ticketId);
    if (issue) {
      linearDesc = issue.description;
      linearComments = issue.comments;
      linearUrl = issue.url;
      linearState = issue.state;
      log(`  Linear: ${issue.name} [${issue.state}]`);
      if (!dryRun && !ticket.prComments) await moveIssue(tracker, issue, issue.startTarget);
    } else {
      log(`  Linear: ticket ${ticketId} not found (using tonight.md context only)`);
    }
  } catch (e) {
    log(`  Linear fetch error: ${(e as Error).message}`);
  }

  const branchBase = ticketBranchName(branchPrefix, ticketId, issue?.name ?? ticketName);
  wt.branch = branchBase;
  const existing = ticket.prComments?.pr ?? await lookUpExistingPr(prHost, branchBase, repoPath);
  if (dryRun) {
    log(`  [dry-run] Would create worktree at ${wt.wtPath} on ${wt.branch}`);
    if (parent) log(`  [dry-run] Would branch from origin/${parent.branch}`);
  } else {
    const startFrom = existing ? { branch: existing.sourceBranch, baseBranch: existing.targetBranch } : undefined;
    wt = createWorktree({ repoPath, ticketId, repo: repoConfig, branchBase, startFrom, stackedOn: parent?.branch }, log);
    if (ticket.prComments && !wt.startedFromPr) {
      const gone = placeholderResult(ticket, "needs_review", "PR branch gone; review comments not addressed", branchPrefix);
      gone.issue = issue;
      gone.worktreePath = wt.wtPath;
      gone.notes = gone.summary;
      await settlePrThreads(prHost, gone, ticket.prComments, { reports: [], pushed: false, verified: false, changed: false }, prWrites, false);
      gone.durationSec = Math.round((Date.now() - startTime) / 1000);
      return gone;
    }
  }
  const continuing = existing !== null && (dryRun || wt.startedFromPr);
  const commands = dryRun ? [] : repoCheckCommands(repoConfig, wt.wtPath);
  const devEnv = repoConfig.devEnv && !dryRun
    ? await startDevEnvToken(repoConfig.devEnv.url, path.join(devEnvDir(ROOT), `${ticketId}.token`), { log })
    : undefined;
  try {
    const agentContext = [
      ...(continuing ? [continuingPrContext(existing.prId)] : []), ...(parent ? [stackedContext(parent)] : []),
      ...(commands.length > 0 ? [checksContext(commands)] : []), ...(devEnv?.context ? [devEnv.context] : []), ...context,
    ];

    const weeklyGateReason = () => weeklyGate(budgetRef, "mid-ticket");
    const agentOptions = {
      shouldAbort: weeklyGateReason,
      shouldPause: () => sessionAbortReason(budgetRef.current),
      waitForSession: async () => { await waitForSession(); weeklyGateReason(); },
      env: agentEnv(process.env), settings: buildAgentSettings(repoConfig, ROOT, { secretFiles: projectEnvFiles() }), repo: repoConfig, instructions,
    };
    const baseline = dryRun ? [] : await runLoggedChecks("before the change", wt.wtPath, commands);
    if (!dryRun) await waitForSession();
    const result = await runAgent(
      wt.wtPath, ticketId, ticketName, agentContext,
      linearDesc, linearComments, linearUrl, linearState, dryRun, agentOptions, Boolean(ticket.prComments),
    );

    const report = result.report;
    const ticketResult: TicketResult = {
      ticket,
      issue,
      status: (report?.status ?? "needs_review") as TicketResult["status"],
      title: report?.title ?? "",
      summary: report?.summary ?? (result.parseError ? `Parse error: ${result.parseError}` : "Agent produced no report."),
      filesCreated: report?.filesCreated ?? [],
      filesModified: report?.filesModified ?? [],
      tests: report?.tests ?? [],
      verifyCommands: report?.verifyCommands ?? [],
      notes: report?.notes ?? "",
      followups: report?.followups ?? [],
      decisions: report?.decisions ?? [],
      worktreePath: wt.wtPath,
      branch: wt.branch,
      durationSec: 0,
      runs: dryRun ? [] : [{ stage: "implement", usage: result.usage }],
    };
    const recordRun = <T extends { usage?: RunUsage }>(stage: string, run: T): T => {
      ticketResult.runs!.push({ stage, usage: run.usage });
      return run;
    };
    if (existing && wt.startedFromPr) {
      ticketResult.prId = existing.prId;
      ticketResult.prUrl = existing.url;
    }
    const outcome = deriveOutcome(result);
    ticketResult.status = outcome.status;
    ticketResult.notes = [ticketResult.notes, ...outcome.notes].filter(Boolean).join(" | ");

    let pushed: PushedBranch | undefined;
    const reports = report?.threads ?? [];
    if (dryRun) {
      log(`  [dry-run] Would review the change on ${wt.branch}, then fix any issues found`);
      const action = prAction(existing, true);
      if (action !== "hold") pushed = { branch: action === "update" ? existing!.sourceBranch : wt.branch, prId: existing?.prId ?? 0 };
      log(action === "update"
        ? `  [dry-run] Would push to existing PR #${existing!.prId} branch ${existing!.sourceBranch}`
        : action === "hold"
          ? `  [dry-run] Would commit on ${wt.branch} but not push: PR #${existing!.prId} has auto-complete set`
          : `  [dry-run] Would commit, push ${wt.branch} and open a new PR into ${wt.baseBranch}`);
      if (ticket.prComments) log(`  [dry-run] Would address ${ticket.prComments.threads.length} review thread(s) on PR #${ticket.prComments.pr.prId}`);
    } else {
      saveLog(`${ticketId}-output.txt`, result.rawOutput);

      const brief: TicketBrief = { ticketId, ticketName, context: agentContext, linearDesc, linearComments, linearUrl, state: linearState };
      const after = outcome.publish && hasChangesVsBase(wt) ? await runLoggedChecks("after the change", wt.wtPath, commands) : undefined;
      let checks = after && classifyChecks(baseline, after);
      const related = relatedTickets(ticketId, repo, [...agentContext, linearDesc], processed);
      try {
        saveLog(`${ticketId}-diff-review.txt`, reviewDiff(wt));
      } catch (e) {
        log(`  Could not save the review diff for ${ticketId}: ${errorMessage(e)}`);
      }
      const stage = await reviewAndFix(outcome.publish, {
        regressions: checks ? regressionFindings(checks) : [],
        recheck: async () => {
          checks = classifyChecks(baseline, await runLoggedChecks("after the fix", wt.wtPath, commands));
          return regressionFindings(checks);
        },
        hasChanges: () => hasChangesVsBase(wt),
        snapshot: () => worktreeSnapshot(wt),
        gateOpen: () => weeklyGateReason() === undefined,
        lenses: REVIEW_LENSES,
        decisions: report?.decisions ?? [],
        find: async (lens, pass) => {
          const extras = { checks, related: related.map(r => ({ ticketId: r.ticketId, branch: r.branch })) };
          if (lens === "codex") {
            return recordRun(lensStage(lens, pass), await runCodexLens({
              budget: codexBudgetRef,
              readUsage: readCodexUsage,
              claudeGateReason: weeklyGateReason,
              sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
              now: Date.now,
              log,
              run: () => runCodexFinder(wt.wtPath, brief, report, wt.baseRef, extras),
            }));
          }
          await waitForSession();
          return recordRun(lensStage(lens, pass), await runFinder(wt.wtPath, lens, brief, report, wt.baseRef, agentOptions, extras));
        },
        dedupe: async (candidates, stage = "review-dedupe") => {
          await waitForSession();
          return recordRun(stage, await runDedupe(wt.wtPath, candidates, agentOptions));
        },
        confirm: async (batch, stage = `review-confirm-${batch.n}`) => {
          await waitForSession();
          return recordRun(stage, await runConfirm(wt.wtPath, brief, report, wt.baseRef, batch, agentOptions, { checks }));
        },
        source: file => readCited(wt.wtPath, file),
        ticketText: ticketText(brief),
        fix: async (findings, round) => {
          await waitForSession();
          return recordRun(roundStage("fix", round), await runFix(wt.wtPath, brief, findings, agentOptions, report?.threads));
        },
        rollbackFix: {
          mark: () => markWorktree(wt),
          restore: mark => {
            restoreWorktree(wt, mark);
            return `The fix run's work is saved on branch ${fixWipBranch(wt)}; ${wt.branch} is back at the reviewed change.`;
          },
        },
        fixReview: {
          capture: () => worktreeTree(wt),
          diff: (from, to) => ({ files: treeDiff(wt, from, to, ["--name-status"]), patch: treeDiff(wt, from, to) }),
          run: async (round, scope, findings, resolutions, added) => {
            await waitForSession();
            return recordRun(roundStage("fix-review", round), await runFixReview(wt.wtPath, brief, wt.baseRef, scope, findings, resolutions, added, agentOptions, { checks, threads: report?.threads }));
          },
        },
        saveOutput: (name, raw) => saveLog(`${ticketId}-${name}.txt`, raw),
        log,
      }).catch((e): ReviewStageOutcome => {
        const reason = errorMessage(e);
        log(`  Review stage errored for ${ticketId}: ${reason}`);
        return {
          review: { outcome: "failed", reason, findings: [], resolutions: [] }, fixReports: [],
          publish: false, needsReview: true, notes: [`Review stage errored: ${reason}; work kept on local branch, not pushed.`],
        };
      });
      applyReviewStage(ticketResult, stage);
      if (checks) ticketResult.checks = checkRecords(checks);
      const notRun = checks?.filter(c => c.status === "not-run") ?? [];
      for (const c of notRun) log(`  Check did not run: ${c.command}`);
      if (notRun.length > 0) ticketResult.notes = [ticketResult.notes, `Checks that did not run: ${notRun.map(c => c.name).join(", ")}.`].filter(Boolean).join(" | ");
      const publish = outcome.publish && stage.publish;

      let committed: ReturnType<typeof commitWorktree> | undefined;
      try {
        const commit = committed = commitWorktree(wt, commitSubject(ticketId, ticketResult.title ?? "", ticketResult.summary), log);
        const excluded = commit === "no_changes" ? [] : excludedPathsInBranch(wt);
        if (excluded.length > 0) {
          const listed = excluded.slice(0, 5).join(", ");
          log(`  Not publishing ${wt.branch}: contains excluded files (${listed})`);
          ticketResult.status = "needs_review";
          ticketResult.notes = [ticketResult.notes, `Branch contains excluded files (${listed}); not pushed.`].filter(Boolean).join(" | ");
        } else if (commit !== "no_changes" && publish) {
          const action = prAction(existing, wt.startedFromPr);
          let pr: PRResult | undefined;
          let pushedTo: ExistingPr | undefined;
          if (action === "update") {
            pushedTo = existing!;
            pr = await updatePullRequest(prHost, ticketResult, pushedTo);
          } else if (action === "hold") {
            holdForAutoComplete(ticketResult, existing!);
          } else {
            pr = await openPullRequest(prHost, ticketResult, wt.baseBranch, parent && { ticketId: parent.ticketId, prId: parent.prId });
            pushedTo = { prId: pr.prId, sourceBranch: wt.branch, targetBranch: wt.baseBranch, autoComplete: false, url: pr.url };
          }
          if (pushedTo) pushed = { branch: pushedTo.sourceBranch, prId: pushedTo.prId };
          if (pr?.pipelineStatus === "failed" && pushedTo) {
            const target = pushedTo;
            const fix = await fixFailingChecks(pr, { ticketId, title: ticketResult.title ?? "" }, {
              runAgent: async context => {
                await waitForSession();
                return recordRun("ci-fix", await runAgent(wt.wtPath, ticketId, ticketName, context, linearDesc, linearComments, linearUrl, linearState, false, agentOptions));
              },
              commit: subject => {
                const outcome = commitWorktree(wt, subject, log);
                if (outcome !== "no_changes" && excludedPathsInBranch(wt).length > 0) throw new Error("CI fix touched excluded files; not pushing.");
                return outcome;
              },
              publish: () => prHost.updatePr(target, wt.branch, wt.wtPath, { log }),
              fetchLogs: checks => prHost.ciFailures(wt.wtPath, checks),
              gateOpen: () => weeklyGateReason() === undefined,
              log,
            });
            settleCi(ticketResult, fix);
          }
        } else if (commit !== "no_changes") {
          log(`  Not publishing ${wt.branch}: ${[...outcome.notes, ...stage.notes].join(" ")}`);
        }
      } catch (e) {
        const message = errorMessage(e);
        log(`  Commit or PR step failed for ${ticketId}: ${message}`);
        ticketResult.status = "needs_review";
        ticketResult.notes = [ticketResult.notes, `Commit/PR failed: ${message}`].filter(Boolean).join(" | ");
      }
      const capStopped = pushed === undefined && (result.abortReason ?? (budgetRef.current.gateHit ? "budget cap reached" : undefined));
      if (ticket.prComments && capStopped) {
        ticketResult.notes = [ticketResult.notes, `Review comments not settled: ${capStopped}`].filter(Boolean).join(" | ");
      } else if (ticket.prComments) {
        const didPush = pushed !== undefined;
        const verified = didPush && !stage.needsReview && ticketResult.pipelineStatus === "succeeded";
        await settlePrThreads(prHost, ticketResult, ticket.prComments, { reports, pushed: didPush, verified, changed: committed !== undefined && committed !== "no_changes" }, prWrites, false);
      }
      try {
        saveLog(`${ticketId}-diff.txt`, branchDiff(wt));
      } catch (e) {
        log(`  Could not save the diff for ${ticketId}: ${errorMessage(e)}`);
      }
    }

    if (!dryRun && issue && !ticket.prComments) await moveIssue(tracker, issue, reviewMove(issue, ticketResult.status));
    ticketResult.durationSec = Math.round((Date.now() - startTime) / 1000);
    log(`  Result: ${ticketResult.status} (${ticketResult.durationSec}s)`);
    processed.set(ticketId, { branch: wt.branch, repo, pushed });
    return ticketResult;
  } finally {
    devEnv?.stop();
  }
}

function freshGate(budgetRef: { current: NightBudget }): UsageGate {
  try {
    budgetRef.current = checkGate(budgetRef.current);
    return budgetRef.current.gateHit ? "hit" : "open";
  } catch (e) {
    logUsageFailure(e, "  ");
    return "unreadable";
  }
}

const ticketWorktrees = (session: SessionResult): string[] =>
  session.tickets.map(t => t.worktreePath).filter(p => p !== "" && existsSync(p));

async function nightPostmortem(session: SessionResult, dryRun: boolean, reportsDir: string, budgetRef: { current: NightBudget }, base: string): Promise<SessionPostmortem> {
  const { date } = session;
  try {
    saveLog(`session-${date}.json`, JSON.stringify(sessionLogData(session, name => existsSync(path.join(logsDir, name)), path.relative(ROOT, logsDir)), null, 2));
    const reason = postmortemSkipReason({ dryRun, tickets: session.tickets, gate: () => freshGate(budgetRef) });
    if (reason) {
      log(`Postmortem skipped: ${reason}`);
      return { outcome: "skipped", reason, suggestions: [] };
    }
    log("Running postmortem");
    await waitForSession();
    const weeklyGateReason = () => weeklyGate(budgetRef, "during the postmortem");
    const { rawOutput, outcome } = await runPostmortem(ROOT, date, path.relative(ROOT, logsDir), ticketWorktrees(session), {
      shouldAbort: weeklyGateReason,
      shouldPause: () => sessionAbortReason(budgetRef.current),
      waitForSession: async () => { await waitForSession(); weeklyGateReason(); },
      env: agentEnv(process.env), settings: buildAgentSettings({ network: [], allowLocalBinding: false }, ROOT, { readLogs: true, secretFiles: projectEnvFiles() }),
    });
    saveLog(`postmortem-${date}.txt`, rawOutput);
    if (outcome.outcome !== "done") {
      log(`Postmortem failed: ${outcome.reason}`);
      return outcome;
    }
    const file = path.join(reportsDir, `${base}-postmortem.md`);
    writeFileSync(file, postmortemMarkdown(date, outcome.suggestions), "utf-8");
    log(`Postmortem: ${outcome.suggestions.length} suggestion(s) in ${file}`);
    return { ...outcome, file: path.relative(ROOT, file) };
  } catch (e) {
    const reason = errorMessage(e);
    log(`Postmortem errored: ${reason}`);
    return { outcome: "failed", reason, suggestions: [] };
  }
}

function parseArgs(): RunArgs {
  try {
    return parseRunArgs(process.argv.slice(2));
  } catch (e) {
    const message = (e as Error).message;
    console.error(message.includes(RUN_USAGE) ? message : `${message}\n${RUN_USAGE}`);
    process.exit(2);
  }
}

function loadProjects(): Project[] {
  try {
    const projects = loadAllProjects();
    if (projects.length === 0) throw new Error("no projects configured: add one under projects/ (see docs/setup.md)");
    return projects;
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}

const claimedByEarlierProjects = (projectName: string): Set<string> => {
  const claimed = new Set<string>();
  for (const name of listProjects().filter(n => n < projectName)) {
    try {
      for (const repo of Object.values(loadProject(name).repos)) claimed.add(path.resolve(repo.path));
    } catch (e) {
      log(`PR sweep: could not read project ${name}: ${(e as Error).message}`);
    }
  }
  return claimed;
};

async function runPrSweep(project: Project, prHost: PrHost, state: PrCommentState, stateFile: string, dryRun: boolean): Promise<SweepResult> {
  const sweep = await sweepPrComments(project.repos, state, {
    host: prHost, teams: project.trackerTeams ?? [],
    claimedElsewhere: claimedByEarlierProjects(project.name),
    log,
  });
  log(sweep.error
    ? `PR sweep failed: ${sweep.error}`
    : `PR sweep: ${sweep.prsScanned} PR(s) scanned, ${sweep.items.length} with pending threads, ${sweep.held.length} held`);
  if (!sweep.error && !dryRun) {
    let pruned = state;
    for (const { repoName, prIds } of sweep.active) pruned = pruneClosed(pruned, repoName, prIds);
    savePrCommentState(stateFile, pruned);
    Object.keys(state).forEach(key => { if (!(key in pruned)) delete state[key]; });
  }
  return sweep;
}

async function main() {
  const args = parseArgs();
  const projects = loadProjects();
  const dryRun = args.dryRun;
  const reportsDir = path.join(REPORTS_DIR, NIGHT_DIR_NAME);
  logsDir = path.join(ROOT, "logs", NIGHT_DIR_NAME);
  const rootToken = getEnv(CLAUDE_TOKEN);
  if (rootToken) process.env[CLAUDE_TOKEN] = rootToken;
  const switcher = createProjectSwitcher({
    load: name => projects.find(p => p.name === name)!,
    useEnv: useProjectEnv,
    getEnv,
    prHost: p => createPrHost(p.prHost, getEnv),
    issueTracker: p => createIssueTracker(p.issueTracker, getEnv),
    startDb: script => {
      if (dryRun) return undefined;
      const db = startTestDb(log, undefined, process.env, script);
      return db && { ...db, stop: () => { db.stop(); delete process.env.TEST_DATABASE_URL; } };
    },
    loadPrState: name => {
      const file = statePaths().prComments(name);
      return { state: loadPrCommentState(file), file };
    },
    genericInstructions: readFileSync(GENERIC_AGENTS_MD, "utf-8"),
  });
  const entered = new Map<string, ProjectContext>();
  const enter = (name: string, options?: { db?: boolean }): ProjectContext => {
    const ctx = switcher.enter(name, options);
    entered.set(name, ctx);
    return ctx;
  };
  const date = localDate();
  const startedAtDate = new Date();
  const startedAt = new Date().toLocaleString("en-US", { timeZone: runtimeSettings().timeZone });
  log(`═══ Nightshift session ${date} started ${dryRun ? "(DRY RUN)" : ""} ═══`);
  log(`Projects: ${projects.map(p => p.name).join(", ")}`);

  mkdirSync(logsDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });
  if (!dryRun) rmSync(devEnvDir(ROOT), { recursive: true, force: true });
  const base = reportBase(date, name => existsSync(path.join(reportsDir, name)));
  const heartbeat = startHeartbeat(
    { pid: process.pid, base, startedAt: startedAtDate },
    {
      write: hb => {
        try {
          writeJsonAtomic(heartbeatFile(logsDir), hb);
        } catch (e) {
          log(`Could not write run.json: ${(e as Error).message}`);
        }
      },
      now: () => new Date(),
      every: (fn, ms) => {
        const handle = setInterval(fn, ms);
        handle.unref();
        return () => clearInterval(handle);
      },
    },
  );

  try {
    const results: TicketResult[] = [];
    let gateHit = false;
    let skipReason = "";
    let budget: NightBudget;
    let ticketError = "";
    let nightAllowance: number | undefined;
    try {
      nightAllowance = loadAllowance(QUEUE_FILE);
    } catch (e) {
      ticketError = (e as Error).message;
      log(`ERROR loading tickets: ${ticketError}`);
    }
    try {
      const { percent: allocationPct, source } = resolveAllowance(args.allowancePercent, nightAllowance, nightlyAllowancePercent());
      budget = startNightBudget(allocationPct);
      log(`Tonight's allocation: ${allocationPct}% (${source}). Started at ${budget.startPct}%, cap ${budget.capPct}%.`);
    } catch (e) {
      const message = (e as Error).message;
      budget = closedBudget(`usage unavailable: ${message}`);
      gateHit = true;
      skipReason = `Skipped – could not read usage at start: ${message}`;
      log(skipReason);
      logUsageFailure(e, "  ");
    }
    const budgetRef = { current: budget };
    const codexBudgetRef = { current: dryRun ? closedBudget("dry run") : await openCodexBudget() };
    const closedAtStart = gateHit;

    let queue: Ticket[] = [];
    if (!ticketError) {
      try {
        const queueRepos: QueueRepos = Object.fromEntries(projects.map(p => [p.name, { names: Object.keys(p.repos), defaultRepo: p.defaultRepo }]));
        queue = loadQueue(QUEUE_FILE, queueRepos);
        log(`Loaded ${queue.length} ticket(s) from ${path.basename(QUEUE_FILE)}`);
      } catch (e) {
        ticketError = (e as Error).message;
        log(`ERROR loading tickets: ${ticketError}`);
      }
    }

    const tonightCount = queue.length;
    const sweeps: { project: string; items: Ticket[] }[] = [];
    const sweepErrors: string[] = [];
    let prsScanned = 0;
    const held: SweepResult["held"] = [];
    for (const project of projects) {
      log(`\n── PR sweep: ${project.name} ──`);
      const { prWrites, prHost } = enter(project.name, { db: false });
      let sweep: SweepResult;
      try {
        sweep = await runPrSweep(project, prHost, prWrites.state, prWrites.file, dryRun);
      } catch (e) {
        const error = `PR sweep crashed: ${errorMessage(e)}`;
        log(error);
        sweep = { items: [], held: [], prsScanned: 0, active: [], error };
      }
      sweeps.push({ project: project.name, items: sweep.items });
      prsScanned += sweep.prsScanned;
      held.push(...sweep.held);
      if (sweep.error) sweepErrors.push(`${project.name}: ${sweep.error}`);
    }
    const tickets = nightOrder(queue, sweeps);
    const prSweep = { prsScanned, items: sweeps.reduce((n, s) => n + s.items.length, 0), held, error: sweepErrors.join("; ") || undefined };

    const processed = new Map<string, ProcessedTicket>();
    try {
      for (const [i, ticket] of tickets.entries()) {
        heartbeat.phase("ticket", { index: i + 1, total: tickets.length, id: ticket.id });
        if (!gateHit) {
          try {
            budgetRef.current = checkGate(budgetRef.current);
            log(budgetGateMessage(budgetRef.current));
            if (budgetRef.current.gateHit) {
              gateHit = true;
              skipReason = `Skipped – nightly budget allocation reached (${budgetRef.current.currentPct}% ≥ cap ${budgetRef.current.capPct}%).`;
            }
          } catch (e) {
            gateHit = true;
            skipReason = `Skipped – could not read usage: ${(e as Error).message}`;
            log(`  ${skipReason}`);
            logUsageFailure(e, "    ");
          }
        }

        if (gateHit) {
          log(`  Skipping ${ticket.id}`);
          results.push(placeholderResult(ticket, "skipped", skipReason, enter(ticket.project!, { db: false }).branchPrefix));
          continue;
        }

        const ctx = enter(ticket.project!);
        const { prWrites } = ctx;
        try {
          const r = await processTicket(ticket, ctx.project, ctx.prHost, ctx.issueTracker, ctx.branchPrefix, ctx.instructions, dryRun, budgetRef, codexBudgetRef, processed, prWrites);
          results.push(r);
        } catch (e) {
          log(`  ERROR processing ${ticket.id}: ${(e as Error).message}`);
          const placeholder = placeholderResult(ticket, "error", (e as Error).message, ctx.branchPrefix);
          if (ticket.prComments) await settlePrThreads(ctx.prHost, placeholder, ticket.prComments, { reports: [], pushed: false, verified: false, changed: false }, prWrites, dryRun);
          results.push(placeholder);
        }
      }
    } finally {
      switcher.stop();
    }

    const session: SessionResult = {
      date,
      startedAt,
      endedAt: new Date().toLocaleString("en-US", { timeZone: runtimeSettings().timeZone }),
      tickets: results,
      budget: budgetRef.current,
      codexBudget: codexBudgetRef.current,
      gateHit,
      skipReason,
      noTasks: tonightCount === 0 && !ticketError,
      ...(ticketError ? { ticketError } : {}),
      projects: projects.map(p => p.name),
      prSweep: { ...prSweep, error: prSweep.error ?? [...entered.values()].find(c => c.prWrites.blocked.reason)?.prWrites.blocked.reason },
    };
    heartbeat.phase("postmortem");
    session.postmortem = await nightPostmortem(session, dryRun, reportsDir, budgetRef, base);

    try {
      if (!closedAtStart) budgetRef.current = checkGate(budgetRef.current);
    } catch (e) {
      log(`Final usage check failed: ${(e as Error).message}`);
      logUsageFailure(e, "  ");
    }
    session.budget = budgetRef.current;
    heartbeat.phase("report");
    session.endedAt = new Date().toLocaleString("en-US", { timeZone: runtimeSettings().timeZone });
    try {
      log(`Night record: ${writeNightRecord(reportsDir, base, nightRecord(session, startedAtDate, new Date(), dryRun))}`);
    } catch (e) {
      log(`Could not write the night record: ${(e as Error).message}`);
    }

    // Write report
    const reportPath = writeReport(session, reportsDir, base);
    log(`\n═══ Report written: ${reportPath} ═══`);
    log(`Open in browser: file://${reportPath}`);

    if (!dryRun && tonightCount > 0) {
      const archivePath = path.join(reportsDir, `${base}-tonight.md`);
      archiveTickets(archivePath, QUEUE_FILE);
      log(`Tickets archived: ${archivePath}`);
    }
  } finally {
    heartbeat.finish();
  }
}

main().catch(err => {
  console.error("FATAL:", err);
  process.exit(1);
});
