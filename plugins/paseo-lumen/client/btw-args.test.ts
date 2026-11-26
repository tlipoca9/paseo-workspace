import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseBtwSlashArgs } from "./btw-args.ts";

describe("parseBtwSlashArgs", () => {
  it("handles empty arguments by opening the overlay without question", () => {
    assert.deepEqual(parseBtwSlashArgs(""), { question: "" });
    assert.deepEqual(parseBtwSlashArgs("   "), { question: "" });
  });

  it("parses default questions without mode override", () => {
    assert.deepEqual(parseBtwSlashArgs("why did the test fail?"), {
      question: "why did the test fail?",
    });
  });

  it("parses plan/read-only flags (-r, --read, --plan, !)", () => {
    assert.deepEqual(parseBtwSlashArgs("-r check server/btw-runner.ts"), {
      modeOverride: "plan",
      question: "check server/btw-runner.ts",
    });
    assert.deepEqual(parseBtwSlashArgs("--plan what exports exist?"), {
      modeOverride: "plan",
      question: "what exports exist?",
    });
    assert.deepEqual(parseBtwSlashArgs("! verify package.json"), {
      modeOverride: "plan",
      question: "verify package.json",
    });
    assert.deepEqual(parseBtwSlashArgs("-r"), {
      modeOverride: "plan",
      question: "",
    });
  });

  it("parses chat-only (-f, --chat) and auto execution (-x, --auto) flags", () => {
    assert.deepEqual(parseBtwSlashArgs("-f summarize the last error"), {
      modeOverride: "chat-only",
      question: "summarize the last error",
    });
    assert.deepEqual(parseBtwSlashArgs("-x run git diff --stat"), {
      modeOverride: "auto",
      question: "run git diff --stat",
    });
  });
});
