export function approvalPolicyForMode(mode: string | undefined): string {
  return mode || "ask";
}
