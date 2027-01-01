/** Server-resolved mailbox grant; request arguments and mail cannot grant access. */
export interface MailPrincipal {
  id: string;
  scopes: readonly string[];
  fromAddresses: readonly string[];
  fromDomains?: readonly string[];
}

export const MAIL_SCOPES = [
  // Reads the SMS of the owner's phone too (ADR 0010, amendment 2026-12-31).
  "mail:read",
  "mail:draft",
  "mail:send",
  "mail:import",
  "mail:routing",
  // Candidate rule changes over MCP. It adds to mail:routing and does not replace it.
  "mail:routing:write",
  // Setting a mail's or SMS's new/kept/done state (ADR 0017). It adds to mail:read.
  "mail:state",
] as const;

export function hasScope(principal: MailPrincipal, scope: string): boolean {
  return principal.scopes.includes(scope);
}
