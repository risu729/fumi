const fields = {
  organizationId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  federationRuleId: /^fdrl_[A-Za-z0-9]{1,64}$/,
  workspaceId: /^wrkspc_[A-Za-z0-9]{1,64}$/,
};

/**
 * The federated credential for Claude (docs/anthropic-federation.md) from
 * `FUMI_ANTHROPIC_FEDERATION`, a JSON object with `organizationId`, `federationRuleId`
 * and `workspaceId`: identifiers of the owner's account, not secrets. Absent or empty adds no binding; anything malformed fails the build.
 */
export function anthropicFederation(value: string | undefined) {
  if (!value) return null;
  const invalid = () => new Error("Invalid Anthropic federation configuration");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid();
  const { organizationId, federationRuleId, workspaceId, ...rest } = parsed as Record<
    string,
    unknown
  >;
  if (
    Object.keys(rest).length > 0 ||
    typeof organizationId !== "string" ||
    typeof federationRuleId !== "string" ||
    typeof workspaceId !== "string" ||
    !fields.organizationId.test(organizationId) ||
    !fields.federationRuleId.test(federationRuleId) ||
    !fields.workspaceId.test(workspaceId)
  )
    throw invalid();
  return { organizationId, federationRuleId, workspaceId };
}
