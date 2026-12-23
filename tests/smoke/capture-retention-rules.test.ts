import { describe, it, expect } from "vitest";
import {
  enforcedRetentionMonths,
  isPurgedStorageKey,
  purgedStorageKey,
  retentionAfterChange,
  retentionChangeAppliesAt,
  retentionCutoff,
  type RetentionSetting,
} from "../../shared/captureRetention";
import { DEFAULT_SCREENSHOT_POLICY } from "../../shared/schema";

const at = (iso: string) => new Date(iso);
const never: RetentionSetting = { months: null, shortenedAt: null, previousMonths: null };

describe("capture image retention rules", () => {
  it("keeps the built-in default on never: it is spread under every stored policy", () => {
    expect(DEFAULT_SCREENSHOT_POLICY.retentionMonths).toBeNull();
  });

  it("keeps the previous period in force for 7 days after a shortening", () => {
    const chosen = retentionAfterChange(never, 3, at("2027-01-10T12:00:00Z"));
    expect(chosen).toEqual({ months: 3, shortenedAt: at("2027-01-10T12:00:00Z"), previousMonths: null });

    expect(enforcedRetentionMonths(chosen, at("2027-01-17T11:59:59Z"))).toBeNull();
    expect(retentionChangeAppliesAt(chosen, at("2027-01-17T11:59:59Z"))).toEqual(at("2027-01-17T12:00:00Z"));
    expect(enforcedRetentionMonths(chosen, at("2027-01-17T12:00:00Z"))).toBe(3);
    expect(retentionChangeAppliesAt(chosen, at("2027-01-17T12:00:00Z"))).toBeNull();
  });

  it("applies a longer period at once and takes back a shortening that was waiting", () => {
    const shortened = retentionAfterChange(
      { months: 12, shortenedAt: null, previousMonths: null },
      3,
      at("2027-01-10T00:00:00Z")
    );
    expect(enforcedRetentionMonths(shortened, at("2027-01-12T00:00:00Z"))).toBe(12);

    const back = retentionAfterChange(shortened, 12, at("2027-01-12T00:00:00Z"));
    expect(back).toEqual({ months: 12, shortenedAt: null, previousMonths: null });
    expect(enforcedRetentionMonths(back, at("2027-02-01T00:00:00Z"))).toBe(12);

    expect(retentionAfterChange(shortened, null, at("2027-01-12T00:00:00Z"))).toEqual(never);
  });

  it("restarts the 7 days when a waiting period is changed to one still shorter than what is in force", () => {
    const first = retentionAfterChange({ months: 12, shortenedAt: null, previousMonths: null }, 3, at("2027-01-10T00:00:00Z"));
    const second = retentionAfterChange(first, 6, at("2027-01-12T00:00:00Z"));

    expect(second).toEqual({ months: 6, shortenedAt: at("2027-01-12T00:00:00Z"), previousMonths: 12 });
    expect(enforcedRetentionMonths(second, at("2027-01-18T00:00:00Z"))).toBe(12);
    expect(enforcedRetentionMonths(second, at("2027-01-19T00:00:00Z"))).toBe(6);
  });

  it("counts a period in calendar months, and ends a short month on its last day", () => {
    expect(retentionCutoff(3, at("2027-05-15T08:30:00Z"))).toEqual(at("2027-02-15T08:30:00Z"));
    expect(retentionCutoff(12, at("2027-05-15T08:30:00Z"))).toEqual(at("2026-05-15T08:30:00Z"));
    expect(retentionCutoff(3, at("2027-05-31T00:00:00Z"))).toEqual(at("2027-02-28T00:00:00Z"));
    expect(retentionCutoff(6, at("2027-03-10T00:00:00Z"))).toEqual(at("2026-09-10T00:00:00Z"));
  });

  it("replaces a purged key with one that names no object and still reads as uploaded", () => {
    const legacy = purgedStorageKey("/objects/agent-screenshots/abc.webp", "abc");
    const scoped = purgedStorageKey("/objects/ws/w1/agent-screenshots/def.webp", "def");
    const web = purgedStorageKey("/objects/uploads/ghi", "row-1");

    expect(legacy).toBe("purged/agent-screenshots/abc");
    expect(scoped).toBe("purged/agent-screenshots/def");
    expect(web).toBe("purged/web/row-1");
    for (const key of [legacy, scoped, web]) {
      expect(isPurgedStorageKey(key)).toBe(true);
      expect(key.startsWith("/objects/")).toBe(false);
      expect(key.startsWith("pending-")).toBe(false);
    }
    expect(isPurgedStorageKey("/objects/agent-screenshots/abc.webp")).toBe(false);
    expect(isPurgedStorageKey("pending-1798016677886")).toBe(false);
  });
});
