// The order of the web client's list (docs/web-client.md, "SMS"), shared by the Worker,
// which merges mail and SMS into a page, and the browser, which merges a fresh page into
// the rows on screen: the two must agree, or a row is skipped or shown twice.

/** A row of the list as the order sees it: its time (null sorts last) and its ID. */
export interface Ordered {
  time: string | null;
  id: string;
}

/**
 * Newest first: by time, then a mail (`mail_`) before an SMS (`sms_`) of the same time,
 * then by ID, newest first, as each query orders its own rows. Negative when `a` comes
 * first.
 */
export function newestFirst(a: Ordered, b: Ordered) {
  const [left, right] = [a.time ?? "", b.time ?? ""];
  if (left !== right) return left < right ? 1 : -1;
  const [mailA, mailB] = [a.id.startsWith("mail_"), b.id.startsWith("mail_")];
  if (mailA !== mailB) return mailA ? -1 : 1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
