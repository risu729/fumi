/**
 * An address as fumi sends to it, its domain in lower case, or null for anything else. A
 * deliberately narrow mailbox syntax avoids display-name and header ambiguity. The web
 * client asks the same before it saves what is typed.
 */
export function mailAddress(value: string): string | null {
  const separator = value.lastIndexOf("@");
  const local = value.slice(0, separator);
  const domain = value.slice(separator + 1);
  if (
    value.length > 254 ||
    separator < 1 ||
    local.length > 64 ||
    !/^[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+$/.test(local) ||
    local.split(".").some((part) => !part) ||
    domain.split(".").length < 2 ||
    domain
      .split(".")
      .some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
  )
    return null;
  return local + value.slice(separator).toLowerCase();
}
