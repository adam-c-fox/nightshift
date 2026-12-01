import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execAsync } from "./exec.js";

export interface DevEnvToken {
  env: Record<string, string>;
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
    if (!stopped) writeFileSync(file, token, { mode: 0o600 });
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    await write();
  } catch (e) {
    log(`  Dev environment token not minted, continuing without it: ${(e as Error).message}`);
    return { env: {}, stop() {} };
  }
  const timer = setInterval(() => {
    write().catch(e => log(`  Dev environment token refresh failed, keeping the old one: ${(e as Error).message}`));
  }, refreshMs);
  timer.unref();
  return { env: { DEV_ENV_URL: url, DEV_ENV_TOKEN_FILE: file }, stop() { stopped = true; clearInterval(timer); rmSync(file, { force: true }); } };
}
