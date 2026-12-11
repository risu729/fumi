// What the Sent list and a sent mail's page show of a send (docs/web-client.md, "Sent").
import Check from "lucide-react/icons/check";
import CircleQuestionMark from "lucide-react/icons/circle-question-mark";
import Clock from "lucide-react/icons/clock";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import type { SentDelivery } from "../src/web-context.ts";
import { Glyph } from "./mail-parts.tsx";

/** Where a send through fumi stands, as the icon that stands for its word. */
const DELIVERY = {
  delivered: { word: "Delivered", icon: Check },
  failed: { word: "Not delivered", icon: TriangleAlert },
  pending: { word: "Sending", icon: Clock },
  unknown: { word: "Outcome unknown", icon: CircleQuestionMark },
} as const;

/**
 * A send's delivery. Most sends are delivered, so that is the icon alone; anything
 * else keeps its word on screen, where a phone shows no tooltip.
 */
export function Delivery({ delivery }: { delivery: SentDelivery }) {
  const { word, icon } = DELIVERY[delivery];
  return <Glyph icon={icon} word={word} alone={delivery !== "delivered"} />;
}
