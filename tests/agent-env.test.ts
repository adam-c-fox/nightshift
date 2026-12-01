import { describe, expect, it } from "vitest";
import { agentEnv, buildAgentSettings } from "../src/agent-env.js";
import { ISSUE_TRACKER_DENIED_TOOLS } from "../src/issue-tracker.js";

describe("agentEnv", () => {
  it("keeps the Claude OAuth token so the agent can log in", () => {
    expect(agentEnv({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "t" })).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "t" });
  });

  it("strips nightshift, cloud and generic secrets, keeps the basics", () => {
    const env = agentEnv({
      PATH: "/bin", HOME: "/h", TF_IN_AUTOMATION: "1",
      LINEAR_API_KEY: "x", AZURE_DEVOPS_EXT_PAT: "x", AZURE_DEVOPS_PAT: "x",
      GITHUB_TOKEN: "x", NPM_TOKEN: "x", SOME_SECRET: "x", OPENAI_API_KEY: "x",
      ARM_CLIENT_SECRET: "x", ARM_SUBSCRIPTION_ID: "sub", AZURE_CLIENT_ID: "x",
      ANTHROPIC_API_KEY: "x",
    });
    expect(env).toEqual({
      PATH: "/bin", HOME: "/h", TF_IN_AUTOMATION: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false", CHECKPOINT_DISABLE: "1",
    });
  });

  it("keeps TEST_DATABASE_URL so the checks and agents can reach the test database", () => {
    const url = "postgresql://nightshift_example:nightshift_example@127.0.0.1:55433/nightshift_example_test";
    expect(agentEnv({ TEST_DATABASE_URL: url })).toMatchObject({ TEST_DATABASE_URL: url });
  });

  it("strips credential-shaped names and keeps harmless ones", () => {
    const env = agentEnv({
      AWS_SECRET_ACCESS_KEY: "x", TF_TOKEN_app_terraform_io: "x", GOOGLE_APPLICATION_CREDENTIALS: "x",
      DEPLOY_KEY: "x", npm_config__authToken: "x",
      SSH_AUTH_SOCK: "s", TMPDIR: "/t", PWD: "/p", NODE_OPTIONS: "--x", npm_config_cache: "/c",
    });
    expect(env).toEqual({
      SSH_AUTH_SOCK: "s", TMPDIR: "/t", PWD: "/p", NODE_OPTIONS: "--x", npm_config_cache: "/c",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false", CHECKPOINT_DISABLE: "1",
    });
  });
});

it("keeps the dev environment variable names out of the secret filter", () => {
  const names = { DEV_ENV_URL: "https://x/", DEV_ENV_TOKEN_FILE: "/f" };
  expect(agentEnv(names)).toMatchObject(names);
});

describe("buildAgentSettings", () => {
  const root = "/Users/adam/Developer/nightshift";
  const repo = { network: ["registry.example.com"], allowLocalBinding: false };

  it("enforces the sandbox with no unsandboxed escape", () => {
    const s = JSON.parse(buildAgentSettings(repo, root));
    expect(s.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(s.sandbox.network.strictAllowlist).toBe(true);
  });

  it("allows only the dev environment host on top of the network list", () => {
    const withDevEnv = JSON.parse(buildAgentSettings({ ...repo, devEnv: { url: "https://org1.crm.dynamics.com/api/data" } }, root));
    expect(withDevEnv.sandbox.network.allowedDomains).toEqual(["registry.example.com", "org1.crm.dynamics.com"]);
    expect(JSON.parse(buildAgentSettings(repo, root)).sandbox.network.allowedDomains).toEqual(["registry.example.com"]);
  });

  it("blocks reading nightshift's .env from Bash and the Read tool", () => {
    const s = JSON.parse(buildAgentSettings(repo, root));
    expect(s.sandbox.filesystem.denyRead).toContain(`${root}/.env`);
    expect(s.permissions.deny).toContain(`Read(/${root}/.env)`);
  });

  it("blocks reading nightshift's logs", () => {
    const s = JSON.parse(buildAgentSettings(repo, root));
    expect(s.sandbox.filesystem.denyRead).toContain(`${root}/logs`);
    expect(s.permissions.deny).toEqual(expect.arrayContaining([`Read(/${root}/logs)`, `Read(/${root}/logs/**)`]));
  });

  it("lets the postmortem read logs but still not .env", () => {
    const s = JSON.parse(buildAgentSettings(repo, root, { readLogs: true }));
    expect(s.sandbox.filesystem.denyRead).not.toContain(`${root}/logs`);
    expect(s.permissions.deny).not.toContain(`Read(/${root}/logs/**)`);
    expect(s.sandbox.filesystem.denyRead).toContain(`${root}/.env`);
    expect(s.permissions.deny).toContain(`Read(/${root}/.env)`);
  });

  it("denies web and connector tools that run outside the sandbox", () => {
    const s = JSON.parse(buildAgentSettings(repo, root));
    expect(s.permissions.deny).toEqual(expect.arrayContaining([
      "WebFetch", "WebSearch", "mcp__claude_ai_Linear", "mcp__claude_ai_Notion",
    ]));
  });

  it("denies every issue tracker connector", () => {
    const s = JSON.parse(buildAgentSettings(repo, root));
    expect(s.permissions.deny).toEqual(expect.arrayContaining(ISSUE_TRACKER_DENIED_TOOLS));
  });

  it("never lets the agent reach Azure DevOps", () => {
    const s = JSON.parse(buildAgentSettings(repo, root));
    expect(s.sandbox.network.allowedDomains).not.toContain("dev.azure.com");
    expect(s.sandbox.network.deniedDomains).toEqual(expect.arrayContaining(["dev.azure.com", "*.visualstudio.com"]));
    expect(s.sandbox.filesystem.denyRead).toContain("~/.azure");
  });

  it("allows exactly the repo's network hosts", () => {
    const s = JSON.parse(buildAgentSettings({ network: ["a.example.com", "localhost"], allowLocalBinding: false }, root));
    expect(s.sandbox.network.allowedDomains).toEqual(["a.example.com", "localhost"]);
  });

  it("allows no hosts when the repo lists none", () => {
    const s = JSON.parse(buildAgentSettings({ network: [], allowLocalBinding: false }, root));
    expect(s.sandbox.network.allowedDomains).toEqual([]);
  });

  it("opens local binding only when the repo asks for it", () => {
    expect(JSON.parse(buildAgentSettings({ network: [], allowLocalBinding: true }, root)).sandbox.network.allowLocalBinding).toBe(true);
    expect(JSON.parse(buildAgentSettings(repo, root)).sandbox.network.allowLocalBinding).toBeUndefined();
  });

  it("denies reading extra secret files", () => {
    const settings = JSON.parse(buildAgentSettings(repo, "/ns", { secretFiles: ["/ns/projects/acme/.env"] }));
    expect(settings.permissions.deny).toContain("Read(//ns/projects/acme/.env)");
    expect(settings.sandbox.filesystem.denyRead).toContain("/ns/projects/acme/.env");
  });

  it("denies every project's env file when given the full list", () => {
    const secretFiles = ["/ns/projects/acme/.env", "/ns/projects/other/.env"];
    for (const readLogs of [false, true]) {
      const settings = JSON.parse(buildAgentSettings(repo, "/ns", { readLogs, secretFiles }));
      expect(settings.permissions.deny).toContain("Read(//ns/projects/other/.env)");
      expect(settings.sandbox.filesystem.denyRead).toContain("/ns/projects/other/.env");
    }
  });
});
