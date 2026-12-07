import { StaleRefError } from "./errors.js";
import type { Observation, Point, Rect, ScreenSize, TapTarget, UiElement } from "./types.js";

/** Depth-first walk. */
export function flatten(elements: UiElement[], into: UiElement[] = []): UiElement[] {
  for (const element of elements) {
    into.push(element);
    flatten(element.children, into);
  }
  return into;
}

/**
 * Assign observation-scoped refs (@e1, @e2, ...) in depth-first order.
 * Refs only mean something while the observation they came from is current.
 */
export function assignRefs(elements: UiElement[]): UiElement[] {
  let next = 0;
  const walk = (list: UiElement[], depth: number): void => {
    for (const element of list) {
      next += 1;
      element.ref = `@e${next}`;
      element.depth = depth;
      walk(element.children, depth + 1);
    }
  };
  walk(elements, 0);
  return elements;
}

export function isActionable(element: UiElement): boolean {
  return element.visible && element.enabled && element.frame.width > 0 && element.frame.height > 0;
}

/** Every visible string an element carries, for text search and for the compact tree. */
export function elementText(element: UiElement): string {
  return [element.label, element.value, element.identifier, element.role]
    .filter((part): part is string => Boolean(part))
    .join(" ");
}

export function displayName(element: UiElement): string {
  return (
    element.label?.trim() ||
    element.value?.trim() ||
    element.identifier?.trim() ||
    element.role
  );
}

export interface ElementMatch {
  element: UiElement;
  score: number;
}

/**
 * Find elements by text. Exact label matches beat prefix matches beat substring
 * matches, and actionable elements beat containers.
 */
export function findElements(observation: Observation, needle: string): ElementMatch[] {
  const wanted = needle.trim().toLowerCase();
  if (!wanted) return [];

  const matches: ElementMatch[] = [];
  for (const element of flatten(observation.elements)) {
    if (!element.visible) continue;
    const label = (element.label ?? "").toLowerCase();
    const value = (element.value ?? "").toLowerCase();
    const identifier = (element.identifier ?? "").toLowerCase();
    const haystack = `${label} ${value} ${identifier}`;

    let score = 0;
    if (label === wanted) score = 100;
    else if (identifier === wanted) score = 95;
    else if (value === wanted) score = 90;
    else if (label.startsWith(wanted)) score = 70;
    else if (label.includes(wanted)) score = 50;
    else if (haystack.includes(wanted)) score = 30;
    if (score === 0) continue;

    if (isActionable(element)) score += 10;
    if (element.role === "application" || element.role === "window") score -= 20;
    matches.push({ element, score });
  }

  return matches.sort((a, b) => b.score - a.score);
}

export function rectCenter(frame: Rect): Point {
  return {
    x: Math.round(frame.x + frame.width / 2),
    y: Math.round(frame.y + frame.height / 2),
  };
}

/**
 * Coordinates from the UI tree are in points; a screenshot is usually in
 * pixels (2x or 3x). If a caller taps at a coordinate that cannot exist in
 * point space, it almost certainly measured it on the screenshot, so map it
 * back instead of tapping outside the screen.
 */
export function scalePointToScreen(
  point: Point,
  screen: ScreenSize,
  pixelSize?: ScreenSize,
): Point {
  const inside =
    point.x >= 0 && point.x <= screen.width && point.y >= 0 && point.y <= screen.height;
  if (inside || !pixelSize || pixelSize.width <= 0 || pixelSize.height <= 0) {
    return { x: Math.round(point.x), y: Math.round(point.y) };
  }
  return {
    x: Math.round((point.x / pixelSize.width) * screen.width),
    y: Math.round((point.y / pixelSize.height) * screen.height),
  };
}

export interface ResolvedTarget {
  element?: UiElement;
  point: Point;
  description: string;
}

/**
 * Turn a tool-level tap target into a concrete point.
 * A ref is resolved against the stored observation and refuses to guess when stale.
 */
export function resolveTapTarget(observation: Observation, target: TapTarget): ResolvedTarget {
  if ("x" in target && "y" in target) {
    return {
      point: { x: Math.round(target.x), y: Math.round(target.y) },
      description: `point ${Math.round(target.x)},${Math.round(target.y)}`,
    };
  }

  if ("ref" in target) {
    const element = flatten(observation.elements).find((candidate) => candidate.ref === target.ref);
    if (!element) throw new StaleRefError(target.ref);
    if (!element.visible) {
      throw new StaleRefError(`${target.ref} (it is no longer visible)`);
    }
    return {
      element,
      point: rectCenter(element.frame),
      description: `${element.ref} ${element.role} "${displayName(element)}"`,
    };
  }

  const matches = findElements(observation, target.label);
  const best = matches[0];
  if (!best) {
    throw new StaleRefError(`label "${target.label}" (nothing on screen matches it)`);
  }
  return {
    element: best.element,
    point: rectCenter(best.element.frame),
    description: `${best.element.ref} ${best.element.role} "${displayName(best.element)}"`,
  };
}

const MAX_LABEL = 80;

function quote(value: string | undefined): string {
  if (!value) return "";
  const single = value.replace(/\s+/g, " ").trim();
  if (!single) return "";
  const clipped = single.length > MAX_LABEL ? `${single.slice(0, MAX_LABEL - 1)}…` : single;
  return ` "${clipped}"`;
}

export function describeElement(element: UiElement, includeFrame = true): string {
  const parts = [`${element.ref} ${element.role}${quote(element.label)}`];
  if (element.value && element.value !== element.label) parts.push(`value${quote(element.value)}`);
  if (element.identifier) parts.push(`id=${element.identifier}`);
  if (!element.enabled) parts.push("disabled");
  if (!element.visible) parts.push("hidden");
  if (includeFrame) {
    const { x, y, width, height } = element.frame;
    parts.push(`[${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}]`);
  }
  return parts.join(" ");
}

export interface CompactTreeResult {
  text: string;
  shown: number;
  total: number;
  truncated: boolean;
}

/**
 * A token-conscious rendering of the screen. This is what the model reads;
 * the full JSON tree stays available for programmatic callers.
 */
export function compactTree(
  observation: Observation,
  options: { maxElements?: number } = {},
): CompactTreeResult {
  const maxElements = options.maxElements ?? 200;
  const visible = flatten(observation.elements).filter(
    (element) => element.visible && element.role !== "application",
  );
  const total = visible.length;
  const shown = visible.slice(0, maxElements);

  const header = `screen ${observation.screen.width}x${observation.screen.height} · ${total} element${total === 1 ? "" : "s"} · source ${observation.source}`;
  const lines = shown.map(
    (element) => `${"  ".repeat(Math.min(element.depth, 8))}${describeElement(element)}`,
  );

  const truncated = total > shown.length;
  const footer = truncated
    ? ["", `… ${total - shown.length} more element(s). Use device_find or a narrower observe to see them.`]
    : [];

  return {
    text: [header, ...lines, ...footer].join("\n"),
    shown: shown.length,
    total,
    truncated,
  };
}

export function emptyTree(source: Observation["source"] = "none"): UiElement[] {
  return [];
}

export function normalizeScreen(width: number, height: number): ScreenSize {
  return {
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height)),
  };
}

/** Strip parent/child structure for transport where a flat list is easier to consume. */
export function toFlatJson(elements: UiElement[]): unknown[] {
  return flatten(elements).map((element) => ({
    ref: element.ref,
    role: element.role,
    label: element.label,
    value: element.value,
    identifier: element.identifier,
    enabled: element.enabled,
    visible: element.visible,
    frame: element.frame,
    depth: element.depth,
  }));
}
