import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { repoSetupCommands, type CheckCommand } from "./checks.js";
import type { RepoConfig } from "./project.js";

export type Log = (msg: string) => void;

export interface WorktreeSpec {
  repoPath: string;
  ticketId: string;
  repo: Pick<RepoConfig, "setup">;
  branchBase: string;
  startFrom?: { branch: string; baseBranch: string };
  stackedOn?: string;
}

export interface Worktree {
  wtPath: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
  startedFromPr: boolean;
}

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

export function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { encoding: "utf-8", cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 10 * 1024 * 1024 });
}

function gitWithIndex(args: string[], cwd: string, indexFile: string): string {
  return execFileSync("git", args, { encoding: "utf-8", cwd, env: { ...process.env, GIT_INDEX_FILE: indexFile }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 10 * 1024 * 1024 });
}

function stderrOf(e: unknown): string {
  const err = e as { stderr?: string | Buffer; message?: string };
  return err.stderr?.toString().trim() || err.message || String(e);
}

const STDERR_TAIL_LINES = 20;

export function execSetupCommand(wtPath: string, { command, cwd }: CheckCommand): void {
  execFileSync("sh", ["-c", command], {
    cwd: cwd ? path.join(wtPath, cwd) : wtPath, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 15 * 60 * 1000, maxBuffer: 10 * 1024 * 1024,
  });
}

export function runSetup(wtPath: string, repo: Pick<RepoConfig, "setup">, log: Log, run: (wtPath: string, step: CheckCommand) => void = execSetupCommand): void {
  for (const step of repoSetupCommands(repo, wtPath)) {
    log(`Setup in ${wtPath}: ${step.name}`);
    try {
      run(wtPath, step);
    } catch (e) {
      throw new Error(`setup "${step.name}" failed in ${wtPath}: ${stderrOf(e).split("\n").slice(-STDERR_TAIL_LINES).join("\n")}`);
    }
  }
}

const SLUG_MAX = 32;
const DANGLING_WORDS = new Set(["a", "an", "and", "the", "of", "for", "from", "to", "in", "on", "with", "by"]);

function slugWords(ticketName: string): string[] {
  const words = ticketName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const kept: string[] = [];
  for (const word of words) {
    if ([...kept, word].join("-").length > SLUG_MAX) break;
    kept.push(word);
  }
  while (kept.length > 1 && DANGLING_WORDS.has(kept[kept.length - 1])) kept.pop();
  return kept;
}

export function ticketBranchName(prefix: string | undefined, ticketId: string, ticketName: string): string {
  const name = [ticketId.toLowerCase(), ...slugWords(ticketName)].join("-");
  const cleanPrefix = prefix?.trim().replace(/\/+$/, "");
  return cleanPrefix ? `${cleanPrefix}/${name}` : name;
}

export function chooseBranchName(base: string, exists: (name: string) => boolean): string {
  if (!exists(base)) return base;
  for (let n = 2; ; n++) {
    if (!exists(`${base}-${n}`)) return `${base}-${n}`;
  }
}

export function worktreePath(repoPath: string, ticketId: string): string {
  return `${path.resolve(repoPath)}-${ticketId}`;
}

function resolveBaseRef(repoPath: string, log: Log): string {
  try {
    git(["fetch", "origin"], repoPath);
  } catch (e) {
    log(`  git fetch failed (branching from local refs): ${stderrOf(e)}`);
  }
  const candidates: string[] = [];
  try {
    candidates.push(git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repoPath).trim());
  } catch { /* origin/HEAD not set */ }
  candidates.push("origin/main", "main");
  for (const ref of candidates) {
    try {
      git(["rev-parse", "--verify", "--quiet", ref], repoPath);
      return ref;
    } catch { /* try next */ }
  }
  throw new Error(`No base branch found in ${repoPath} (tried ${candidates.join(", ")})`);
}

function stackBaseRef(repoPath: string, parentBranch: string): string {
  const ref = `origin/${parentBranch}`;
  if (!refExists(repoPath, ref)) throw new Error(`Base branch ${ref} not found after fetching origin; not falling back to main`);
  return ref;
}

function refExists(repoPath: string, ref: string): boolean {
  try {
    git(["rev-parse", "--verify", "--quiet", ref], repoPath);
    return true;
  } catch {
    return false;
  }
}

function branchMissingOnRemote(repoPath: string, branch: string): boolean {
  try {
    git(["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], repoPath);
    return false;
  } catch (e) {
    return (e as { status?: number }).status === 2;
  }
}

function isRegisteredWorktree(repoPath: string, wtPath: string): boolean {
  const target = realpathSync(wtPath);
  return git(["worktree", "list", "--porcelain"], repoPath)
    .split("\n")
    .filter(line => line.startsWith("worktree "))
    .some(line => {
      try {
        return realpathSync(line.slice("worktree ".length)) === target;
      } catch {
        return false;
      }
    });
}

function isOrphanedWorktreeOf(repoPath: string, wtPath: string): boolean {
  const dotGit = path.join(wtPath, ".git");
  if (!existsSync(dotGit) || !lstatSync(dotGit).isFile()) return false;
  const gitdir = readFileSync(dotGit, "utf-8").match(/^gitdir: (.+)$/m)?.[1];
  if (!gitdir) return false;
  const metaParent = path.dirname(path.resolve(wtPath, gitdir));
  const commonDir = path.resolve(repoPath, git(["rev-parse", "--git-common-dir"], repoPath).trim());
  return path.basename(metaParent) === "worktrees"
    && existsSync(path.dirname(metaParent))
    && realpathSync(path.dirname(metaParent)) === realpathSync(commonDir);
}

function salvageUncommittedWork(wtPath: string, ticketId: string, log: Log): void {
  if (git(["status", "--porcelain", ...PATHSPEC], wtPath).trim() === "") return;
  git(["add", "-A", ...PATHSPEC], wtPath);
  git([...NO_HOOKS, "commit", "-m", `wip: salvage uncommitted work (${ticketId})`, ...PATHSPEC], wtPath);
  log(`  Salvaged uncommitted work from interrupted run in ${wtPath}`);
}

function removeStaleWorktree(repoPath: string, wtPath: string, ticketId: string, log: Log): void {
  git(["worktree", "prune"], repoPath);
  if (!existsSync(wtPath)) return;
  log(`Cleaning stale worktree: ${wtPath}`);
  if (isRegisteredWorktree(repoPath, wtPath)) salvageUncommittedWork(wtPath, ticketId, log);
  try {
    git(["worktree", "remove", "--force", wtPath], repoPath);
  } catch {
    if (!isOrphanedWorktreeOf(repoPath, wtPath)) {
      throw new Error(`Refusing to delete ${wtPath}: not a worktree of ${repoPath}`);
    }
    rmSync(wtPath, { recursive: true, force: true });
    git(["worktree", "prune"], repoPath);
  }
}

export function createWorktree(spec: WorktreeSpec, log: Log, run?: (wtPath: string, step: CheckCommand) => void): Worktree {
  const { repoPath, ticketId, repo, branchBase, startFrom, stackedOn } = spec;
  const wtPath = worktreePath(repoPath, ticketId);

  removeStaleWorktree(repoPath, wtPath, ticketId, log);

  const defaultBaseRef = resolveBaseRef(repoPath, log);
  const freshBaseRef = stackedOn ? stackBaseRef(repoPath, stackedOn) : defaultBaseRef;
  const prRef = startFrom ? `origin/${startFrom.branch}` : null;
  const fallbackCause = prRef === null ? null
    : !refExists(repoPath, prRef) ? "not available locally (fetch failed?)"
    : branchMissingOnRemote(repoPath, startFrom!.branch) ? "deleted on origin"
    : null;
  const startedFromPr = prRef !== null && fallbackCause === null;
  if (startFrom && fallbackCause) {
    log(`  PR branch ${startFrom.branch} no longer on origin; starting fresh from ${freshBaseRef} (${fallbackCause})`);
  }
  const localExists = (name: string) => refExists(repoPath, `refs/heads/${name}`);
  const branch = chooseBranchName(branchBase, startedFromPr ? localExists : name => localExists(name) || !branchMissingOnRemote(repoPath, name));
  const baseRef = startedFromPr ? prRef : freshBaseRef;
  const baseBranch = startedFromPr ? startFrom!.baseBranch : freshBaseRef.replace(/^origin\//, "");
  git(["worktree", "add", "-b", branch, wtPath, baseRef], repoPath);
  log(`Worktree created: ${wtPath} (branch: ${branch} from ${baseRef})`);
  const baseCommit = git(["rev-parse", "HEAD"], wtPath).trim();

  runSetup(wtPath, repo, log, run);

  return { wtPath, branch, baseRef: baseCommit, baseBranch, startedFromPr };
}

export const EXCLUDED_PATHS = ["node_modules", "tfplan", "*.tfplan"];
export type CommitOutcome = "committed" | "agent_committed" | "no_changes";

const PATHSPEC = ["--", ".", ...EXCLUDED_PATHS.flatMap(p => [`:(exclude,glob)**/${p}`, `:(exclude,glob)**/${p}/**`])];

function commitsAhead(wt: Worktree): number {
  return Number(git(["rev-list", "--count", `${wt.baseRef}..HEAD`], wt.wtPath).trim());
}

export function commitWorktree(wt: Worktree, subject: string, log: Log): CommitOutcome {
  const dirty = git(["status", "--porcelain", ...PATHSPEC], wt.wtPath).trim() !== "";
  if (dirty) {
    git(["add", "-A", ...PATHSPEC], wt.wtPath);
    git([...NO_HOOKS, "commit", "-m", subject], wt.wtPath);
    log(`Committed: ${wt.branch}`);
    return "committed";
  }
  if (commitsAhead(wt) > 0) {
    log(`Agent already committed on ${wt.branch}`);
    return "agent_committed";
  }
  log(`No changes to commit on ${wt.branch}`);
  return "no_changes";
}

const isExcludedPath = (file: string): boolean =>
  file.split("/").some(segment => segment === "node_modules" || segment === "tfplan" || segment.endsWith(".tfplan"));

export function excludedPathsInBranch(wt: Worktree): string[] {
  return git(["diff", "--name-only", `${wt.baseRef}..HEAD`], wt.wtPath).split("\n").filter(isExcludedPath);
}

export function branchDiff(wt: Worktree): string {
  return git(["diff", `${wt.baseRef}..HEAD`], wt.wtPath);
}

export function worktreeTree(wt: Worktree): string {
  const scratch = mkdtempSync(path.join(tmpdir(), "nightshift-index-"));
  const tempIndex = path.join(scratch, "index");
  try {
    const realIndex = path.resolve(wt.wtPath, git(["rev-parse", "--git-path", "index"], wt.wtPath).trim());
    if (existsSync(realIndex)) copyFileSync(realIndex, tempIndex);
    else gitWithIndex(["read-tree", "HEAD"], wt.wtPath, tempIndex);
    gitWithIndex(["add", "-A", ...PATHSPEC], wt.wtPath, tempIndex);
    return gitWithIndex(["write-tree"], wt.wtPath, tempIndex).trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function reviewDiff(wt: Worktree): string {
  return git(["diff", wt.baseRef, worktreeTree(wt)], wt.wtPath);
}

export function hasChangesVsBase(wt: Worktree): boolean {
  return git(["status", "--porcelain", ...PATHSPEC], wt.wtPath).trim() !== "" || commitsAhead(wt) > 0;
}

function fileFingerprint(filePath: string): Buffer | string {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) return `link:${readlinkSync(filePath)}`;
  return stat.isFile() ? readFileSync(filePath) : "other";
}

export function worktreeSnapshot(wt: Worktree): string {
  const hash = createHash("sha256");
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", ...PATHSPEC], wt.wtPath).split("\0").filter(Boolean).sort();
  hash.update(git(["rev-parse", "HEAD"], wt.wtPath));
  hash.update(git(["status", "--porcelain", ...PATHSPEC], wt.wtPath));
  hash.update(git(["diff", "HEAD", ...PATHSPEC], wt.wtPath));
  for (const file of untracked) {
    hash.update(`\0${file}\0`);
    hash.update(fileFingerprint(path.join(wt.wtPath, file)));
  }
  return hash.digest("hex");
}

export function treeDiff(wt: Worktree, from: string, to: string, args: string[] = []): string {
  return git(["diff", ...args, from, to, ...PATHSPEC], wt.wtPath);
}

export interface WorktreeMark { head: string; tree: string }

export const markWorktree = (wt: Worktree): WorktreeMark => ({ head: git(["rev-parse", "HEAD"], wt.wtPath).trim(), tree: worktreeTree(wt) });

export const fixWipBranch = (wt: Worktree): string => `${wt.branch}-fix-wip`;

export function restoreWorktree(wt: Worktree, mark: WorktreeMark): void {
  const wip = git(["commit-tree", worktreeTree(wt), "-p", "HEAD", "-m", `wip: fix run on ${wt.branch}`], wt.wtPath).trim();
  git(["branch", "-f", fixWipBranch(wt), wip], wt.wtPath);
  git(["reset", "--hard", mark.head], wt.wtPath);
  git(["clean", "-fdq"], wt.wtPath);
  git(["read-tree", "--reset", "-u", mark.tree], wt.wtPath);
  git(["reset", "-q"], wt.wtPath);
}
