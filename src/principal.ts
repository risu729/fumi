/** Server-resolved mailbox grant; request arguments and mail cannot grant access. */
export interface MailPrincipal {
  id: string;
  scopes: readonly string[];
  fromAddresses: readonly string[];
  fromDomains?: readonly string[];
}

export const MAIL_SCOPES = [
  "mail:read",
  "mail:draft",
  "mail:send",
  "mail:events",
  "mail:import",
  "mail:routing",
  // Candidate rule changes over MCP. It adds to mail:routing and does not replace it.
  "mail:routing:write",
  // SMS from the owner's phone (ADR 0010): search_sms, read_sms and the last SMS time in
  // get_profile. Mail scopes grant no SMS, and sms:read grants no mail.
  "sms:read",
  // Setting a mail's or SMS's new/kept/done state (ADR 0017). It adds to mail:read; an SMS
  // ID also needs sms:read.
  "mail:state",
] as const;

export function hasScope(principal: MailPrincipal, scope: string): boolean {
  return principal.scopes.includes(scope);
}
