export const ISTACK_CI_CHECKS = ["istack/quality", "istack/receipts"] as const;
export const PR_STEP_PREFIX = "iStack PR #";
export const RECEIPT_BODY_STEP_PREFIX = "iStack receipts body ";
export const VERIFIER_OPT_OUT_STEP = "iStack receipts verification disabled";
export const RECEIPT_BODY_STEP_TEMPLATE =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions workflow expression
  "iStack receipts body ${{ steps.receipt-body.outputs.sha256 }}";
export const PR_STEP_TEMPLATE =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions workflow expression
  "iStack PR #${{ github.event.pull_request.number }} base ${{ github.event.pull_request.base.ref }}";
