import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execAsync } from "./exec.js";

export interface DevEnvToken {
  context?: string;
  stop(): void;
}

export const devEnvDir = (root: string) => path.join(root, "state", "dev-env");

export async function mintDevEnvToken(url: string): Promise<string> {
  const { stdout } = await execAsync("az", [
    "account", "get-access-token", "--resource", new URL(url).origin, "--query", "accessToken", "-o", "tsv",
  ], { env: process.env, timeoutMs: 60_000 });
  const token = stdout.trim();
  if (!token) throw new Error("az returned no token");
  return token;
}

export async function startDevEnvToken(
  url: string,
  file: string,
  { mint = mintDevEnvToken, refreshMs = 4 * 60 * 1000, log }: { mint?: (url: string) => Promise<string>; refreshMs?: number; log: (msg: string) => void },
): Promise<DevEnvToken> {
  let stopped = false;
  const write = async () => {
    const token = await mint(url);
    if (!stopped) writeFileSync(file, `Authorization: Bearer ${token}\n`, { mode: 0o600 });
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    await write();
  } catch (e) {
    log(`  Dev environment token not minted, continuing without it: ${(e as Error).message}`);
    return { stop() {} };
  }
  const timer = setInterval(() => {
    write().catch(e => log(`  Dev environment token refresh failed, keeping the old one: ${(e as Error).message}`));
  }, refreshMs);
  timer.unref();
  const base = new URL("api/data/v9.2/", url).href;
  const context = `Personal dev environment ${base} is reachable for this ticket (see the project instructions). Call it exactly like this, with the literal path and URL: curl -s -H @${file} ${base}<path>. That file holds the Authorization header; never print or copy it.`;
  return { context, stop() { stopped = true; clearInterval(timer); rmSync(file, { force: true }); } };
}
