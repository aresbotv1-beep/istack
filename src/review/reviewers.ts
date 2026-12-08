/** The label a reviewer carries when it shares the builder's provider. Shown in the PR body. */
export const SAME_PROVIDER_LABEL = "same-provider reviewer (no second provider available)";

/** Provider prefixes that are never allowed as code reviewers or council judges. */
export const BANNED_REVIEWER_PROVIDERS = ["openai", "codex", "chatgpt"] as const;

const BANNED_REVIEWER_NAME = /\b(openai|codex|chatgpt|gpt-\d)\b/i;

/**
 * Whether a provider name is banned from code review and council judging (OpenAI / Codex).
 * Matches exact names ("openai", "codex", "chatgpt") and prefixed forms ("openai/...",
 * "openai-codex", "codex:...").
 */
export function isBannedReviewerProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return BANNED_REVIEWER_PROVIDERS.some(
    (banned) =>
      normalized === banned ||
      normalized.startsWith(`${banned}:`) ||
      normalized.startsWith(`${banned}/`) ||
      normalized.startsWith(`${banned}-`),
  );
}

/** Whether a free-text reviewer label names a banned OpenAI / Codex reviewer. */
export function isBannedReviewerName(reviewer: string): boolean {
  return BANNED_REVIEWER_NAME.test(reviewer);
}

export type ReviewerVia = "delegate_task" | "claude -p" | "cursor-agent" | "fresh-context subagent";

export type ReviewerChoice =
  | {
      kind: "cross-provider" | "same-provider";
      via: ReviewerVia;
      /** Lower-case provider name, e.g. "anthropic". */
      provider: string;
      /** The command prefix to run; the caller appends the prompt. Absent for harness tools. */
      argv?: string[];
      label: string;
    }
  | {
      kind: "unavailable";
      reason: string;
    };

export interface ReviewerProbe {
  /** Whether a command is on PATH. Probing must not run the command. */
  hasCommand: (name: string) => boolean;
  /** Providers the harness's delegate_task tool can reach, when the harness reports one. */
  delegateTaskProviders?: string[];
}

export interface ReviewerCli {
  via: Exclude<ReviewerVia, "delegate_task" | "fresh-context subagent">;
  command: string;
  provider: string;
  argv: string[];
}

/** In preference order. Non-OpenAI CLIs only; cursor-agent counts as its own provider. Also the council's judge list. */
export const REVIEWER_CLIS: readonly ReviewerCli[] = [
  { via: "claude -p", command: "claude", provider: "anthropic", argv: ["claude", "-p"] },
  {
    via: "cursor-agent",
    command: "cursor-agent",
    provider: "cursor",
    argv: ["cursor-agent", "-p"],
  },
];

/**
 * Pick one reviewer from a different non-OpenAI provider than the builder: the harness's
 * delegate_task first, then claude -p, cursor-agent. OpenAI / Codex providers are never selected.
 * With no second non-OpenAI provider, fall back to a fresh-context reviewer from the builder's own
 * provider (when it is non-OpenAI), labelled so; if the builder itself is OpenAI/Codex and no
 * non-OpenAI provider is available, return unavailable. Pure; runs nothing.
 */
export function chooseReviewer(input: {
  builderProvider: string;
  probe: ReviewerProbe;
}): ReviewerChoice {
  const builder = input.builderProvider.trim().toLowerCase();
  const delegated = (input.probe.delegateTaskProviders ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p !== "" && !isBannedReviewerProvider(p));
  const other = delegated.find((p) => p !== builder);
  if (other) {
    return {
      kind: "cross-provider",
      via: "delegate_task",
      provider: other,
      label: `delegate_task (${other})`,
    };
  }
  const present = REVIEWER_CLIS.filter(
    (cli) => !isBannedReviewerProvider(cli.provider) && input.probe.hasCommand(cli.command),
  );
  const cross = present.find((cli) => cli.provider !== builder);
  if (cross) {
    return {
      kind: "cross-provider",
      via: cross.via,
      provider: cross.provider,
      argv: [...cross.argv],
      label: `${cross.via} (${cross.provider})`,
    };
  }
  if (isBannedReviewerProvider(builder)) {
    return {
      kind: "unavailable",
      reason:
        "no allowed code reviewer available: OpenAI/Codex models are disallowed for code review and no non-OpenAI provider was found",
    };
  }
  if (delegated.includes(builder)) {
    return {
      kind: "same-provider",
      via: "delegate_task",
      provider: builder,
      label: SAME_PROVIDER_LABEL,
    };
  }
  const own = present.find((cli) => cli.provider === builder);
  if (own) {
    return {
      kind: "same-provider",
      via: own.via,
      provider: builder,
      argv: [...own.argv],
      label: SAME_PROVIDER_LABEL,
    };
  }
  return {
    kind: "same-provider",
    via: "fresh-context subagent",
    provider: builder,
    label: SAME_PROVIDER_LABEL,
  };
}
