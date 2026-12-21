import { attribution } from "./quoted-reply.ts";

/** Skip formatting between blocks. A text node after a quote can be an inline reply. */
function previous(node: ChildNode | null): ChildNode | null {
  let current = node;
  while (
    current &&
    (current.nodeName === "BR" || (current.nodeType === 3 && !current.textContent?.trim()))
  )
    current = current.previousSibling;
  return current;
}

/** Hidden preview text can have a box but no height, or be fully transparent. */
function visible(element: HTMLElement) {
  const box = element.getBoundingClientRect();
  return (
    box.width > 0 &&
    box.height > 0 &&
    element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })
  );
}

/**
 * Only the trailing attribution and its blockquote, in the already cleaned frame.
 * Follow the last child through Gmail's wrapping divs. An ordinary blockquote, a
 * forward or any answer alongside or after the quote must stay in view.
 */
export function quotedHtml(document: Document): HTMLElement[] | null {
  const body = document.body;
  if (!body) return null;
  let last = previous(body.lastChild);
  while (last?.nodeName === "DIV") last = previous(last.lastChild);
  if (last?.nodeName !== "BLOCKQUOTE" || last !== body.querySelector("blockquote")) return null;
  const quote = last as HTMLElement;
  const before = previous(quote.previousSibling);
  if (before?.nodeName !== "DIV" && before?.nodeName !== "P") return null;
  const header = before as HTMLElement;
  if (
    !(
      header.matches(".gmail_attr, .moz-cite-prefix") ||
      quote.matches('.gmail_quote, [type="cite"]') ||
      quote.parentElement?.classList.contains("gmail_quote")
    ) ||
    header.querySelector("div, p, table, img, pre, ul, ol, hr") ||
    !visible(header) ||
    !visible(quote) ||
    !attribution(header.innerText) ||
    !quote.innerText.trim()
  )
    return null;

  // A message consisting only of quoted mail has nothing else to show. Ignore styles
  // and invisible preheaders when looking for the actual reply before the attribution.
  for (let part: Node | null = header; part && part !== body; part = part.parentNode) {
    for (let prior = part.previousSibling; prior; prior = prior.previousSibling) {
      if (prior.nodeType === 3 && prior.textContent?.trim()) return [header, quote];
      if (prior.nodeType === 1) {
        const element = prior as HTMLElement;
        if (visible(element) && element.innerText.trim()) return [header, quote];
      }
    }
  }
  return null;
}

/** Keep the original nodes and their inline display settings. Show them for printing. */
export function foldHtml(parts: HTMLElement[], fit: () => void) {
  const saved = parts.map(({ style }) => ({
    style,
    value: style.display,
    priority: style.getPropertyPriority("display"),
  }));
  const show = () => {
    for (const { style, value, priority } of saved) style.setProperty("display", value, priority);
    fit();
  };
  const hide = () => {
    for (const { style } of saved) style.setProperty("display", "none", "important");
    fit();
  };
  const print = matchMedia("print");
  const update = () => (print.matches ? show() : hide());
  print.addEventListener("change", update);
  window.addEventListener("beforeprint", show);
  window.addEventListener("afterprint", hide);
  update();
  return () => {
    print.removeEventListener("change", update);
    window.removeEventListener("beforeprint", show);
    window.removeEventListener("afterprint", hide);
    show();
  };
}
