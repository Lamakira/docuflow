import { defineConfig } from "vitest/config";
import base from "../vitest.config";

// Database-free regression checks. Never run the DB-resetting global harness.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    globalSetup: [],
    setupFiles: [],
    include: [
      "tests/unit/idle-polling.test.ts",
      "tests/smoke/web-timer-no-tab-idle.test.ts",
      "tests/smoke/agent-timer-resync.test.ts",
      "tests/smoke/agent-paused-timer.test.ts",
      "tests/smoke/agent-no-timer-reminder.test.ts",
      "tests/smoke/agent-timer-switch.test.ts",
    ],
  },
});
