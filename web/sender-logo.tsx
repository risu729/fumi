// The sender's BIMI logo (docs/bimi.md, ADR 0018): a small icon before the sender's name,
// "a small icon is enough" (owner, 2026-12-12 04:11 UTC). The same for a
// verified mark, a common mark and a self-asserted logo; what it rests on is in the mail's
// details. Decorative beside the name it stands for, so screen readers skip it.
import { useState } from "react";

/**
 * The logo on a white rounded square (a logo drawn on a clear ground stays readable in the
 * dark theme), 20 px by default or 64 px in the details; nothing when there is none or it
 * does not load.
 */
export function SenderLogo(props: { logo: string | null; large?: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!props.logo || failed === props.logo) return null;
  const logo = props.logo;
  return (
    <img
      src={logo}
      alt=""
      width={props.large ? 64 : 20}
      height={props.large ? 64 : 20}
      decoding="async"
      onError={() => setFailed(logo)}
      className={`shrink-0 bg-white object-contain ring-1 ring-line ${props.large ? "size-16 rounded-xl" : "size-5 rounded-[5px]"}`}
    />
  );
}
