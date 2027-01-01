// What the Sent list and a sent mail's page show of a send (docs/web-client.md, "Sent").
import Check from "lucide-react/icons/check";
import CircleQuestionMark from "lucide-react/icons/circle-question-mark";
import Clock from "lucide-react/icons/clock";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import type { SentDelivery } from "../src/web/web-context.ts";
import { Glyph } from "./mail-parts.tsx";

/** Where a send through fumi stands, as the icon that stands for its word. */
const DELIVERY = {
  delivered: { word: "Delivered", icon: Check, tone: "text-faint" },
  failed: { word: "Not delivered", icon: TriangleAlert, tone: "font-semibold text-warn" },
  pending: { word: "Sending", icon: Clock, tone: "text-muted" },
  unknown: { word: "Outcome unknown", icon: CircleQuestionMark, tone: "text-warn" },
} as const;

/**
 * A send's delivery. Most sends are delivered, so that is the icon alone; anything
 * else keeps its word on screen, where a phone shows no tooltip, and a problem its colour.
 */
export function Delivery({ delivery }: { delivery: SentDelivery }) {
  const { word, icon, tone } = DELIVERY[delivery];
  return (
    <Glyph
      icon={icon}
      word={word}
      alone={delivery !== "delivered"}
      className={`shrink-0 text-[13px] ${tone}`}
    />
  );
}
