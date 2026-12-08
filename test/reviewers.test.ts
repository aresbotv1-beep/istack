import { describe, expect, it } from "vitest";
import { chooseReviewer, SAME_PROVIDER_LABEL } from "../src/review/reviewers.js";

const has =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

describe("chooseReviewer", () => {
  it("prefers the harness's delegate_task when it reaches another non-OpenAI provider", () => {
    const choice = chooseReviewer({
      builderProvider: "anthropic",
      probe: {
        hasCommand: has("codex", "claude", "cursor-agent"),
        delegateTaskProviders: ["anthropic", "openai", "google"],
      },
    });
    expect(choice).toMatchObject({
      kind: "cross-provider",
      via: "delegate_task",
      provider: "google",
    });
  });

  it("never selects openai, codex, azure-openai, gpt-*, or o-series via delegate_task or PATH", () => {
    const choice = chooseReviewer({
      builderProvider: "anthropic",
      probe: {
        hasCommand: has("codex", "cursor-agent"),
        delegateTaskProviders: [
          "anthropic",
          "openai",
          "codex",
          "gpt-4o",
          "gpt-4o-mini",
          "gpt5",
          "gpt-5",
          "o3",
          "o4-mini",
          "azure-openai",
        ],
      },
    });
    expect(choice).toMatchObject({
      kind: "cross-provider",
      via: "cursor-agent",
      provider: "cursor",
    });
    expect(choice.kind !== "unavailable" && choice.argv).toEqual(["cursor-agent", "-p"]);
  });

  it("falls through claude -p, cursor-agent in order, skipping codex and the builder's own", () => {
    expect(
      chooseReviewer({ builderProvider: "google", probe: { hasCommand: has("codex", "claude") } }),
    ).toMatchObject({ via: "claude -p", provider: "anthropic", argv: ["claude", "-p"] });
    expect(
      chooseReviewer({ builderProvider: "openai", probe: { hasCommand: has("codex", "claude") } }),
    ).toMatchObject({ via: "claude -p", provider: "anthropic", argv: ["claude", "-p"] });
    expect(
      chooseReviewer({
        builderProvider: "anthropic",
        probe: { hasCommand: has("codex", "claude", "cursor-agent") },
      }),
    ).toMatchObject({ via: "cursor-agent", provider: "cursor", argv: ["cursor-agent", "-p"] });
  });

  it("labels a same-provider fresh-context reviewer when only the builder's non-OpenAI provider exists", () => {
    const viaCli = chooseReviewer({
      builderProvider: "anthropic",
      probe: { hasCommand: has("codex", "claude"), delegateTaskProviders: ["openai", "codex"] },
    });
    expect(viaCli).toEqual({
      kind: "same-provider",
      via: "claude -p",
      provider: "anthropic",
      argv: ["claude", "-p"],
      label: SAME_PROVIDER_LABEL,
    });
    expect(SAME_PROVIDER_LABEL).toBe("same-provider reviewer (no second provider available)");
    const bare = chooseReviewer({ builderProvider: "anthropic", probe: { hasCommand: has() } });
    expect(bare).toMatchObject({
      kind: "same-provider",
      via: "fresh-context subagent",
      label: SAME_PROVIDER_LABEL,
    });
  });

  it("refuses to fall back to OpenAI or Codex when the builder is OpenAI/Codex and no other provider exists", () => {
    for (const builderProvider of [
      "OpenAI",
      "codex",
      "openai-codex",
      "gpt-4o",
      "gpt-4o-mini",
      "gpt5",
      "gpt-5",
      "gpt-5.5-codex",
      "o3",
      "o4-mini",
      "azure-openai",
    ]) {
      const choice = chooseReviewer({
        builderProvider,
        probe: { hasCommand: has("codex"), delegateTaskProviders: ["openai", "codex", "gpt-4o"] },
      });
      expect(choice, builderProvider).toMatchObject({
        kind: "unavailable",
        reason: expect.stringMatching(/openai|codex/i),
      });
    }
  });

  it("matches the builder's provider case-insensitively", () => {
    const choice = chooseReviewer({
      builderProvider: "Anthropic",
      probe: { hasCommand: has("claude") },
    });
    expect(choice.kind).toBe("same-provider");
  });

  it("names the reviewer and its provider in the cross-provider label", () => {
    const choice = chooseReviewer({
      builderProvider: "google",
      probe: { hasCommand: has("claude") },
    });
    expect(choice.kind !== "unavailable" && choice.label).toBe("claude -p (anthropic)");
  });
});
