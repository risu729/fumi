import type { WriteRefusal } from "../src/web/web-context.ts";

/** What fumi's refusal means, and the field it is about. */
export function refusalOf(why: WriteRefusal): { text: string; field?: "from" } {
  if (why.status !== "refused")
    return {
      text: {
        not_allowed: "This sign-in may not send mail.",
        unavailable: "fumi could not be reached.",
        conflict: "This draft was changed or sent elsewhere.",
      }[why.status],
    };
  switch (why.code) {
    case "sender_forbidden":
    case "from_address_required":
    case "invalid_address":
      return { text: "fumi cannot send from this address.", field: "from" };
    case "invalid_recipients":
      return { text: "One mail goes to 50 addresses at most." };
    case "invalid_send_at":
      return { text: "Choose a time in the next 30 days." };
    case "reply_context_unavailable":
      return {
        text: "An answer that waits is held back when another one comes meanwhile. fumi does not have all of this conversation to watch it, so this one can only be sent now.",
      };
    case "invalid_body":
      return { text: "The text is empty or too long to send." };
    case "invalid_attachments":
      return { text: "One mail holds 32 files at most." };
    case "forward_too_large":
      return { text: "The mail is too long to forward." };
    case "attachment_limit":
    case "original_attachments_too_large":
    case "message_too_large":
      return { text: "The files are too large for one mail, which holds 16 MB of them." };
    case "send_content_unavailable":
    case "attachment_unavailable":
      return { text: "fumi no longer has all of what it was." };
    case "original_unavailable":
    case "reply_not_found":
    case "message_not_found":
    case "reply_headers_unavailable":
      return { text: "The mail it belongs to can no longer be read." };
    default:
      return { text: `fumi did not take it (${why.code}).` };
  }
}
