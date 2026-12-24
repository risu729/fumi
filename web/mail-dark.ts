// The mail's frame in the app's dark colours (owner, 2026-12-11 15:10 UTC: "I want the
// background colour to follow the theme"). Mail is written for a white page, so the
// page's script, which may change the frame's document (`allow-same-origin`; the frame
// itself runs none), recolours it as mail apps do in dark mode: light grounds become dark,
// keeping their hue, and text that would then be hard to read becomes light. Images, and
// whatever is drawn on a picture, stay as written. docs/web-client.md "Mail HTML" has the
// rules.

type Rgba = [red: number, green: number, blue: number, alpha: number];

/** The app's dark surface (`--surface` in web/app.css), the ground of the frame. */
const SURFACE: Rgba = [0x17, 0x19, 0x1c, 1];
/** The app's dark text (`--text`), for text with no colour of its own. */
const TEXT = "#eceef0";
/** Grounds lighter than this (relative luminance) are made dark. */
const LIGHT_GROUND = 0.4;
/** The contrast text keeps with its ground before it is made light (WCAG AA). */
const READABLE = 4.5;

/** A computed colour as browsers give it (`rgb(…)`, `rgba(…)`), or null for other forms. */
function parse(value: string): Rgba | null {
  const match = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)];
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
function luminance([red, green, blue]: Rgba): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrast(one: Rgba, other: Rgba): number {
  const [a, b] = [luminance(one), luminance(other)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function toHsl([red, green, blue]: Rgba): [number, number, number] {
  const [r, g, b] = [red / 255, green / 255, blue / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return [hue * 60, saturation, lightness];
}

function fromHsl(hue: number, saturation: number, lightness: number, alpha: number): Rgba {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const part = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const sectors: [number, number, number][] = [
    [chroma, part, 0],
    [part, chroma, 0],
    [0, chroma, part],
    [0, part, chroma],
    [part, 0, chroma],
    [chroma, 0, part],
  ];
  const [r, g, b] = sectors[Math.floor(hue / 60) % 6]!;
  const base = lightness - chroma / 2;
  return [
    Math.round((r + base) * 255),
    Math.round((g + base) * 255),
    Math.round((b + base) * 255),
    alpha,
  ];
}

const css = ([red, green, blue, alpha]: Rgba) =>
  alpha < 1 ? `rgb(${red} ${green} ${blue} / ${alpha})` : `rgb(${red} ${green} ${blue})`;

/** A light ground made dark, keeping its hue: white becomes about the app's surface. */
function darkGround(color: Rgba): Rgba {
  const [hue, saturation] = toHsl(color);
  return fromHsl(hue, saturation * 0.6, 0.07 + (1 - luminance(color)) * 0.4, color[3]);
}

/** Text made light, keeping its hue: black becomes about the app's text colour. */
function lightText(color: Rgba): Rgba {
  const [hue, saturation, lightness] = toHsl(color);
  return fromHsl(hue, saturation, 0.92 - lightness * 0.4, color[3]);
}

const SIDES = ["top", "right", "bottom", "left"] as const;

/**
 * Whether an element is drawn on a picture its text was written for: a gradient, or an
 * image that fills it (repeated, or sized to cover or fit). A small icon placed once
 * (`no-repeat`), as lists and buttons use, is not one.
 */
function picture(style: CSSStyleDeclaration): boolean {
  const image = style.backgroundImage;
  if (image === "none") return false;
  if (image.includes("gradient(")) return true;
  return (
    !style.backgroundRepeat.split(",").every((repeat) => repeat.trim() === "no-repeat") ||
    /\b(?:cover|contain)\b/.test(style.backgroundSize)
  );
}

/**
 * Recolours the frame's document for the dark scheme. Each element's colours are read as
 * the browser computed them for the mail as written, all before any is written, then set
 * on the element with `!important`, over the mail's own rules.
 */
export function darkenMail(document: Document) {
  const view = document.defaultView;
  const body = document.body;
  if (!view || !body) return;
  const changes: [HTMLElement, string, string][] = [];
  // The ground each element ends up on: its own when it has one, else its parent's.
  const grounds = new Map<Element, Rgba>([[document.documentElement, SURFACE]]);
  // Elements drawn on a picture (a background image), left as written.
  const onPicture = new WeakSet<Element>();
  for (const element of [body, ...body.querySelectorAll<HTMLElement>("*")]) {
    const parent = element.parentElement;
    if (parent && onPicture.has(parent)) {
      onPicture.add(element);
      continue;
    }
    if (element.localName === "img") continue;
    const style = view.getComputedStyle(element);
    if (picture(style)) {
      // Its text keeps the colour it has here, not what its parent gets below.
      onPicture.add(element);
      changes.push([element, "color", style.color]);
      continue;
    }
    let ground = (parent && grounds.get(parent)) ?? SURFACE;
    const own = parse(style.backgroundColor);
    if (own && own[3] > 0) {
      // A see-through ground is judged as if solid: close enough for text on it.
      ground = luminance(own) > LIGHT_GROUND ? darkGround(own) : own;
      if (ground !== own) changes.push([element, "background-color", css(ground)]);
      ground = [ground[0], ground[1], ground[2], 1];
    }
    grounds.set(element, ground);
    const text = parse(style.color);
    if (text && contrast(text, ground) < READABLE) {
      const light = lightText(text);
      if (contrast(light, ground) > contrast(text, ground))
        changes.push([element, "color", css(light)]);
    }
    for (const side of SIDES) {
      if (["none", "hidden"].includes(style.getPropertyValue(`border-${side}-style`))) continue;
      const border = parse(style.getPropertyValue(`border-${side}-color`));
      if (!border) continue;
      // A light line made dark like a ground; a dark one, which would vanish, made light.
      if (luminance(border) > LIGHT_GROUND)
        changes.push([element, `border-${side}-color`, css(darkGround(border))]);
      else if (contrast(border, ground) < 1.5)
        changes.push([element, `border-${side}-color`, css(lightText(border))]);
    }
  }
  for (const [element, property, value] of changes)
    element.style.setProperty(property, value, "important");
  const root = document.documentElement;
  root.style.setProperty("color-scheme", "dark", "important");
  root.style.setProperty("background", css(SURFACE), "important");
  root.style.setProperty("color", TEXT, "important");
}
