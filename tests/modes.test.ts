import { describe, expect, it } from "vitest";
import { approvalPolicyForMode } from "../server/modes.js";

describe("approvalPolicyForMode", () => {
  it("defaults to ask and preserves native catalog policy names", () => {
    expect(approvalPolicyForMode(undefined)).toBe("ask");
    expect(approvalPolicyForMode("accept-edits")).toBe("accept-edits");
    expect(approvalPolicyForMode("read-only")).toBe("read-only");
    expect(approvalPolicyForMode("yolo")).toBe("yolo");
  });
});
