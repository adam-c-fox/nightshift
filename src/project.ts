import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ISSUE_TRACKER_KINDS, type IssueTrackerKind } from "./issue-tracker.js";
import { PR_HOST_KINDS, type PrHostKind } from "./pr-host.js";

export const PROJECTS_DIR = path.resolve(import.meta.dirname, "..", "projects");
export const REPO_NAME_PATTERN = "[a-z0-9][a-z0-9_-]*";
export const REPO_NAME = new RegExp(`^${REPO_NAME_PATTERN}$`);
export const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const NIGHT_DIR_NAME = "night";
export const TRACKER_TEAM_KEY = /^[A-Z][A-Z0-9]*$/;

export interface RepoCommand {
  command: string;
  in?: string[];
}

export interface RepoCheck extends RepoCommand {
  name: string;
}

export interface RepoConfig {
  path: string;
  description: string;
  setup: RepoCommand[];
  checks: RepoCheck[];
  network: string[];
  allowLocalBinding: boolean;
  tools: string[];
  devEnv?: { url: string };
}

export interface Project {
  name: string;
  dir: string;
  repos: Record<string, RepoConfig>;
  defaultRepo: string;
  instructions: string;
  testDbScript?: string;
  issueTracker: IssueTrackerKind;
  trackerProjects: string[];
  trackerTeams?: string[];
  prHost: PrHostKind;
  envFile: string;
}

type RawConfig = {
  repos?: Record<string, Record<string, unknown>>;
  defaultRepo?: unknown;
  testDb?: unknown;
  allowancePercent?: unknown;
  issueTracker?: unknown;
  trackerProjects?: unknown;
  trackerTeams?: unknown;
  linearProjects?: unknown;
  linearTeams?: unknown;
  prHost?: unknown;
};

export function isValidPercent(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= 100
  );
}

export function resolveDefaultRepo(
  repoNames: string[],
  configured: unknown,
): string {
  const defaultRepo =
    configured ??
    (repoNames.length === 1
      ? repoNames[0]
      : reject(`set defaultRepo to one of ${repoNames.join(", ")}`));
  if (typeof defaultRepo !== "string" || !repoNames.includes(defaultRepo)) {
    reject(
      `defaultRepo "${defaultRepo}" is not one of ${repoNames.join(", ")}`,
    );
  }
  return defaultRepo as string;
}

export function resolveTestDbPath(
  dir: string,
  testDb: unknown,
  exists: (p: string) => boolean,
): string | undefined {
  if (testDb === undefined) return undefined;
  const script = path.resolve(dir, String(testDb));
  if (!exists(script)) reject(`testDb script ${script} does not exist`);
  return script;
}

const REPO_KEYS = ["path", "description", "setup", "checks", "network", "allowLocalBinding", "tools", "devEnv"];
const DEV_ENV_KEYS = ["url"];
const SETUP_KEYS = ["command", "in"];
const CHECK_KEYS = ["name", "command", "in"];

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isNonEmptyString);

function parseCommands(repoName: string, label: string, raw: unknown, keys: string[], fail: (reason: string) => never): RepoCheck[] {
  if (!Array.isArray(raw)) return fail(`repo ${repoName} ${label} must be a list`);
  return raw.map((entry: Record<string, unknown>, i) => {
    const where = `repo ${repoName} ${label}[${i}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return fail(`${where} must be an object`);
    const unknown = Object.keys(entry).find(key => !keys.includes(key));
    if (unknown) fail(`${where} has unknown key "${unknown}" (expected ${keys.join(", ")})`);
    if (keys.includes("name") && !isNonEmptyString(entry.name)) fail(`${where} needs a name`);
    if (!isNonEmptyString(entry.command)) fail(`${where} needs a command`);
    const globs = entry.in === undefined ? undefined : typeof entry.in === "string" ? [entry.in] : entry.in;
    if (globs !== undefined && (!isStringList(globs) || globs.length === 0)) fail(`${where} "in" must be a glob or a list of globs`);
    return { name: entry.name as string, command: entry.command, ...(globs ? { in: globs as string[] } : {}) };
  });
}

function parseDevEnv(repoName: string, raw: unknown, fail: (reason: string) => never): { url: string } {
  const where = `repo ${repoName} devEnv`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(`${where} must be an object`);
  const unknown = Object.keys(raw).find(key => !DEV_ENV_KEYS.includes(key));
  if (unknown) fail(`${where} has unknown key "${unknown}" (expected ${DEV_ENV_KEYS.join(", ")})`);
  const { url } = raw as { url?: unknown };
  if (typeof url !== "string" || !URL.canParse(url) || new URL(url).protocol !== "https:") fail(`${where} needs an https url`);
  return { url: url as string };
}

function parseRepo(repoName: string, repo: Record<string, unknown>, fail: (reason: string) => never): RepoConfig {
  if ("toolchain" in repo) {
    fail(`repo ${repoName}: "toolchain" was removed; list setup, checks, network and tools instead (see docs/setup.md)`);
  }
  const unknown = Object.keys(repo).find(key => !REPO_KEYS.includes(key));
  if (unknown) fail(`repo ${repoName} has unknown key "${unknown}" (expected ${REPO_KEYS.join(", ")})`);
  const checks = parseCommands(repoName, "checks", repo.checks, CHECK_KEYS, fail);
  if (checks.length === 0) fail(`repo ${repoName} needs at least one check`);
  const duplicate = checks.find((c, i) => checks.findIndex(o => o.name === c.name) !== i);
  if (duplicate) fail(`repo ${repoName} has two checks named "${duplicate.name}"`);
  const setup = repo.setup === undefined ? [] : parseCommands(repoName, "setup", repo.setup, SETUP_KEYS, fail)
    .map(({ name: _name, ...step }) => step);
  const network = repo.network ?? [];
  const tools = repo.tools ?? [];
  if (!isStringList(network)) fail(`repo ${repoName} network must be a list of domains`);
  if (!isStringList(tools)) fail(`repo ${repoName} tools must be a list of command prefixes`);
  const allowLocalBinding = repo.allowLocalBinding ?? false;
  if (typeof allowLocalBinding !== "boolean") fail(`repo ${repoName} allowLocalBinding must be true or false`);
  const devEnv = repo.devEnv === undefined ? undefined : parseDevEnv(repoName, repo.devEnv, fail);
  return {
    path: repo.path as string,
    description: String(repo.description ?? ""),
    setup, checks,
    network: network as string[],
    allowLocalBinding: allowLocalBinding as boolean,
    tools: tools as string[],
    ...(devEnv ? { devEnv } : {}),
  };
}

function reject(reason: string): never {
  throw new Error(reason);
}

function reasoned<T>(fail: (reason: string) => never, resolve: () => T): T {
  try {
    return resolve();
  } catch (e) {
    return fail((e as Error).message);
  }
}

export function parseProjectConfig(
  name: string,
  dir: string,
  raw: unknown,
  exists: (p: string) => boolean,
): Omit<Project, "instructions"> {
  const fail = (reason: string): never => {
    throw new Error(`project "${name}": ${reason}`);
  };
  const config = (raw ?? {}) as RawConfig;
  const entries = Object.entries(config.repos ?? {});
  if (entries.length === 0) fail("needs at least one repo");

  const repos: Record<string, RepoConfig> = {};
  for (const [repoName, repo] of entries) {
    if (!REPO_NAME.test(repoName)) {
      fail(
        `repo "${repoName}" must be a lowercase name (letters, digits, "_" or "-", starting with a letter or digit)`,
      );
    }
    const parsed = parseRepo(repoName, repo, fail);
    if (typeof repo.path !== "string" || !path.isAbsolute(repo.path)) {
      fail(`repo ${repoName} path must be absolute`);
    }
    if (!exists(repo.path as string))
      fail(`repo ${repoName} path ${repo.path} does not exist`);
    repos[repoName] = parsed;
  }

  const defaultRepo = reasoned(fail, () =>
    resolveDefaultRepo(Object.keys(repos), config.defaultRepo),
  );
  const testDbScript = reasoned(fail, () =>
    resolveTestDbPath(dir, config.testDb, exists),
  );

  if (config.allowancePercent !== undefined)
    fail("allowancePercent moved to NIGHTLY_ALLOWANCE_PERCENT in the root .env");

  if (config.linearProjects !== undefined) fail("linearProjects was renamed to trackerProjects");
  if (config.linearTeams !== undefined) fail("linearTeams was renamed to trackerTeams");

  if (!ISSUE_TRACKER_KINDS.includes(config.issueTracker as IssueTrackerKind))
    fail(`issueTracker must be one of: ${ISSUE_TRACKER_KINDS.join(", ")}`);

  const trackerProjects = config.trackerProjects;
  if (!isStringList(trackerProjects) || trackerProjects.length === 0)
    fail("trackerProjects must be a non-empty list of tracker project names");

  const trackerTeams = config.trackerTeams ?? [];
  if (
    !Array.isArray(trackerTeams) ||
    !trackerTeams.every(
      (team) => typeof team === "string" && TRACKER_TEAM_KEY.test(team),
    )
  ) {
    fail('trackerTeams must be a list of team keys like "ENG"');
  }
  const teams = trackerTeams as string[];

  if (!PR_HOST_KINDS.includes(config.prHost as PrHostKind))
    fail(`prHost must be one of: ${PR_HOST_KINDS.join(", ")}`);

  return {
    name,
    dir,
    repos,
    defaultRepo,
    testDbScript,
    issueTracker: config.issueTracker as IssueTrackerKind,
    trackerProjects: trackerProjects as string[],
    ...(teams.length > 0 ? { trackerTeams: teams } : {}),
    prHost: config.prHost as PrHostKind,
    envFile: path.join(dir, ".env"),
  };
}

export function listProjects(projectsDir = PROJECTS_DIR): string[] {
  if (!existsSync(projectsDir)) return [];
  return readdirSync(projectsDir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        existsSync(path.join(projectsDir, d.name, "project.json")),
    )
    .map((d) => d.name)
    .sort();
}

export function projectEnvFiles(projectsDir = PROJECTS_DIR): string[] {
  if (!existsSync(projectsDir)) return [];
  return readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(projectsDir, d.name, ".env"))
    .sort();
}

export function readRawProjectConfig(
  name: string,
  projectsDir = PROJECTS_DIR,
): { dir: string; configFile: string; raw: unknown } {
  if (!PROJECT_NAME.test(name)) {
    throw new Error(`invalid project name "${name}"`);
  }
  if (name === NIGHT_DIR_NAME) {
    throw new Error(`"${NIGHT_DIR_NAME}" is reserved for night output`);
  }
  const dir = path.join(projectsDir, name);
  const configFile = path.join(dir, "project.json");
  if (!existsSync(configFile)) {
    throw new Error(
      `project "${name}" not found in ${projectsDir} (available: ${listProjects(projectsDir).join(", ") || "none"})`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configFile, "utf-8"));
  } catch (e) {
    throw new Error(
      `project "${name}": ${configFile} is not valid JSON: ${(e as Error).message}`,
    );
  }
  return { dir, configFile, raw };
}

export function loadProject(name: string, projectsDir = PROJECTS_DIR): Project {
  const { dir, raw } = readRawProjectConfig(name, projectsDir);
  const parsed = parseProjectConfig(name, dir, raw, existsSync);
  const agentsFile = path.join(dir, "AGENTS.md");
  return {
    ...parsed,
    instructions: existsSync(agentsFile)
      ? readFileSync(agentsFile, "utf-8")
      : "",
  };
}

export function loadAllProjects(projectsDir = PROJECTS_DIR): Project[] {
  const projects = listProjects(projectsDir).map((name) => loadProject(name, projectsDir));
  const owners = new Map<string, string>();
  for (const project of projects) {
    for (const trackerProject of project.trackerProjects) {
      const owner = owners.get(trackerProject);
      if (owner !== undefined) {
        throw new Error(`Tracker project "${trackerProject}" is claimed by both ${owner} and ${project.name}`);
      }
      owners.set(trackerProject, project.name);
    }
  }
  return projects;
}

export function projectForTrackerProject(
  projects: Pick<Project, "name" | "trackerProjects">[],
  trackerProject: string | null,
): string | undefined {
  if (trackerProject === null) return undefined;
  return projects.find((p) => p.trackerProjects.includes(trackerProject))?.name;
}

export function sharedTrackerKind(
  projects: Pick<Project, "name" | "issueTracker">[],
): IssueTrackerKind | undefined {
  const kinds = new Set(projects.map((p) => p.issueTracker));
  if (kinds.size > 1) {
    const listed = projects.map((p) => `${p.name}: ${p.issueTracker}`).join(", ");
    throw new Error(`projects use different issue trackers (${listed}); the shared queue needs one`);
  }
  return projects[0]?.issueTracker;
}
