import { beforeEach, describe, expect, it, vi } from "vitest";

const runWithWatchdog = vi.fn();
vi.mock("../src/process.js", () => ({ runWithWatchdog }));

const { execClaude, runFix, editProfile, TURN_LIMIT_WRAP_UP } = await import("../src/claude.js");

const envelope = (fields: object) => JSON.stringify({ type: "result", result: "", num_turns: 80, ...fields });
const maxTurns = { stdout: envelope({ subtype: "error_max_turns", errors: ["Reached maximum number of turns (80)"] }), stderr: "", status: 1, signal: null };
const wrapped = { stdout: envelope({ subtype: "success", result: "---REPORT---\nstatus: partial\n---" }), stderr: "", status: 0, signal: null };
const options = { env: {}, settings: "{}" };
const run = (wrapUp?: string) => execClaude("/w", "do it", "sys", editProfile(), options, [], wrapUp);

beforeEach(() => runWithWatchdog.mockReset());

describe("execClaude turn limit", () => {
  it("resumes the session with a small turn budget and uses its output", async () => {
    runWithWatchdog.mockResolvedValueOnce(maxTurns).mockResolvedValueOnce(wrapped);
    const result = await run(TURN_LIMIT_WRAP_UP);
    expect(runWithWatchdog).toHaveBeenCalledTimes(2);
    const [, first] = runWithWatchdog.mock.calls[0];
    const [, second, secondOpts] = runWithWatchdog.mock.calls[1];
    expect(second[second.indexOf("--max-turns") + 1]).toBe("5");
    expect(second[second.indexOf("--resume") + 1]).toBe(first[first.indexOf("--session-id") + 1]);
    expect(secondOpts.input).toBe(TURN_LIMIT_WRAP_UP);
    expect(result.stdout).toContain("status: partial");
    expect(result.failure).toBeUndefined();
  });

  it("does not wrap up without a wrap-up prompt", async () => {
    runWithWatchdog.mockResolvedValueOnce(maxTurns);
    await run();
    expect(runWithWatchdog).toHaveBeenCalledTimes(1);
  });

  it("does not wrap up after other failures", async () => {
    runWithWatchdog.mockResolvedValueOnce({ ...maxTurns, stdout: envelope({ subtype: "error_during_execution" }) });
    await run(TURN_LIMIT_WRAP_UP);
    expect(runWithWatchdog).toHaveBeenCalledTimes(1);
  });

  it("names the error in the failure instead of the bare exit status", async () => {
    runWithWatchdog.mockResolvedValueOnce(maxTurns);
    expect((await run()).failure).toBe("claude failed: Reached maximum number of turns (80)");
  });

  it("does not wrap up a fix run", async () => {
    runWithWatchdog.mockResolvedValueOnce(maxTurns);
    const brief = { ticketId: "T-1", ticketName: "t", context: [], linearComments: [] };
    const result = await runFix("/w", brief as never, [], { ...options, instructions: "sys" });
    expect(runWithWatchdog).toHaveBeenCalledTimes(1);
    expect(result.failure).toBe("claude failed: Reached maximum number of turns (80)");
  });
});
