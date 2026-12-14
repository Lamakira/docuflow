import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ENTRY_ALREADY_STOPPED, isAlreadyStopped } from "../../shared/timerRefusals";

/**
 * 2026-12-14: a Timer stopped from the desktop agent stayed on the web chip until
 * the next poll, and stopping it there showed "Could not stop the timer — Entry is
 * already stopped". A stop on a Timer already stopped is done, not a failure.
 */
describe("Timer stopped elsewhere", () => {
  it("recognises only the already-stopped refusal", () => {
    expect(isAlreadyStopped(new Error(ENTRY_ALREADY_STOPPED))).toBe(true);
    expect(isAlreadyStopped(new Error("Entry is not running"))).toBe(false);
    expect(isAlreadyStopped(new Error("Failed to stop time tracking"))).toBe(false);
    expect(isAlreadyStopped("Entry is already stopped")).toBe(false);
    expect(isAlreadyStopped(null)).toBe(false);
  });

  it("keeps the spelling the desktop agent matches", () => {
    // desktop-agent/src/lib/timerCommandFailure.ts matches the substring "already stopped".
    expect(ENTRY_ALREADY_STOPPED).toBe("Entry is already stopped");
  });

  it("server and client share one spelling", () => {
    const literal = '"Entry is already stopped"';
    for (const file of ["server/routes.ts", "server/agentRoutes.ts"]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("message: ENTRY_ALREADY_STOPPED");
      expect(source, file).not.toContain(literal);
    }
    const client = readFileSync("client/src/contexts/TimeTrackerContext.tsx", "utf8");
    expect(client).toContain("isAlreadyStopped(");
    expect(client).not.toContain('already stopped"');
  });

  it("reads the Timers again after any refused command", () => {
    const client = readFileSync("client/src/contexts/TimeTrackerContext.tsx", "utf8");
    const body = client.slice(client.indexOf("function reportFailure"), client.indexOf("const pauseMutation"));
    expect(body).toMatch(/invalidateAll\(\)/);
  });
});
