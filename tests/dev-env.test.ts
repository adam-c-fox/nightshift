import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevEnvToken } from "../src/dev-env.js";

const url = "https://org1.crm.dynamics.com/";
const file = () => join(mkdtempSync(join(tmpdir(), "dev-env-")), "nested", "t.token");

afterEach(() => vi.useRealTimers());

describe("startDevEnvToken", () => {
  it("writes the Authorization header with mode 0600 and names the literal file and URL in the context", async () => {
    const f = file();
    const token = await startDevEnvToken(url, f, { mint: async () => "tok", log: () => {} });
    expect(readFileSync(f, "utf-8")).toBe("Authorization: Bearer tok\n");
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(token.context).toContain(`curl -s -H @${f} https://org1.crm.dynamics.com/api/data/v9.2/<path>`);
    token.stop();
  });

  it("carries on with no context when the first mint fails, without logging a token", async () => {
    const f = file();
    const log = vi.fn();
    const token = await startDevEnvToken(url, f, { mint: async () => { throw new Error("az not logged in"); }, log });
    expect(token.context).toBeUndefined();
    expect(existsSync(f)).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("az not logged in"));
    token.stop();
  });

  it("deletes the file on stop", async () => {
    const f = file();
    const token = await startDevEnvToken(url, f, { mint: async () => "tok", log: () => {} });
    token.stop();
    expect(existsSync(f)).toBe(false);
  });

  it("rewrites the token on refresh and keeps the old one when a refresh fails", async () => {
    vi.useFakeTimers();
    const f = file();
    const log = vi.fn();
    const mint = vi.fn<(u: string) => Promise<string>>()
      .mockResolvedValueOnce("first").mockResolvedValueOnce("second").mockRejectedValueOnce(new Error("boom"));
    const token = await startDevEnvToken(url, f, { mint, refreshMs: 1000, log });
    await vi.advanceTimersByTimeAsync(1000);
    expect(readFileSync(f, "utf-8")).toBe("Authorization: Bearer second\n");
    await vi.advanceTimersByTimeAsync(1000);
    expect(readFileSync(f, "utf-8")).toBe("Authorization: Bearer second\n");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("boom"));
    token.stop();
  });

  it("does not write a refresh that resolves after stop", async () => {
    vi.useFakeTimers();
    const f = file();
    let resolveLate!: (t: string) => void;
    const late = new Promise<string>(r => { resolveLate = r; });
    const mint = vi.fn<(u: string) => Promise<string>>().mockResolvedValueOnce("first").mockReturnValueOnce(late);
    const token = await startDevEnvToken(url, f, { mint, refreshMs: 1000, log: () => {} });
    await vi.advanceTimersByTimeAsync(1000);
    token.stop();
    resolveLate("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(existsSync(f)).toBe(false);
  });
});
