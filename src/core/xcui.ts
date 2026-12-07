/**
 * Parser for the XML page source that WebDriverAgent returns from
 * GET /session/<id>/source.
 *
 * WDA emits a single, well-formed XML document whose element names are
 * XCUIElementType* and whose frames are absolute. We only need those
 * attributes, so a small scanner beats pulling in an XML dependency, and it
 * survives the occasional stray '>' inside a quoted attribute value.
 */

import type { ScreenSize, UiElement } from "../core/types.js";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

function findTagEnd(xml: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function parseAttributes(body: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const key = match[1] ?? "";
    const value = match[2] ?? match[3] ?? "";
    attributes[key] = decodeEntities(value);
  }
  return attributes;
}

function roleFromTag(tag: string): string {
  const stripped = tag.replace(/^XCUIElementType/, "");
  if (!stripped) return "element";
  return stripped.charAt(0).toLowerCase() + stripped.slice(1);
}

export interface ParsedXcuiSource {
  elements: UiElement[];
  screen: ScreenSize;
}

/**
 * Parse a WDA page source into a UiElement forest.
 *
 * WDA puts x/y/width/height on every node, so children are already in absolute
 * coordinates... except for a few container types that omit them, in which case
 * the parent's frame is inherited.
 */
export function parseXcuiSource(xml: string): ParsedXcuiSource {
  const roots: UiElement[] = [];
  // null entries are transparent wrapper tags (AppiumAUT, etc.) that we skip
  // while keeping their children attached to the nearest real ancestor.
  const stack: Array<UiElement | null> = [];
  let screen: ScreenSize = { width: 0, height: 0 };

  const nearestElement = (): UiElement | undefined => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const candidate = stack[index];
      if (candidate) return candidate;
    }
    return undefined;
  };

  let cursor = 0;
  while (cursor < xml.length) {
    const open = xml.indexOf("<", cursor);
    if (open < 0) break;
    const close = findTagEnd(xml, open + 1);
    if (close < 0) break;

    const raw = xml.slice(open + 1, close);
    cursor = close + 1;

    if (!raw || raw.startsWith("?") || raw.startsWith("!")) continue;

    if (raw.startsWith("/")) {
      stack.pop();
      continue;
    }

    const selfClosing = raw.trimEnd().endsWith("/");
    const body = selfClosing ? raw.slice(0, raw.lastIndexOf("/")) : raw;
    const nameMatch = /^([^\s/>]+)/.exec(body);
    if (!nameMatch) continue;
    const tag = nameMatch[1] ?? "";

    if (!tag.startsWith("XCUIElementType")) {
      // Wrapper element: remember the nesting without emitting a node.
      if (!selfClosing) stack.push(null);
      continue;
    }

    const attributes = parseAttributes(body.slice(tag.length));
    const parent = nearestElement();
    const width = Number.parseFloat(attributes["width"] ?? "0");
    const height = Number.parseFloat(attributes["height"] ?? "0");
    const frame = {
      x: Number.parseFloat(attributes["x"] ?? "0") || 0,
      y: Number.parseFloat(attributes["y"] ?? "0") || 0,
      width: Number.isFinite(width) && width > 0 ? width : (parent?.frame.width ?? 0),
      height: Number.isFinite(height) && height > 0 ? height : (parent?.frame.height ?? 0),
    };

    const element: UiElement = {
      ref: "",
      role: roleFromTag(tag),
      label: attributes["label"] || attributes["name"] || undefined,
      value: attributes["value"] || undefined,
      identifier: attributes["name"] || undefined,
      enabled: attributes["enabled"] !== "false",
      visible: attributes["visible"] !== "false",
      frame,
      depth: parent ? parent.depth + 1 : 0,
      children: [],
    };

    if (parent) {
      parent.children.push(element);
    } else {
      roots.push(element);
    }

    const root = roots[0];
    if (root && root.frame.width > 0 && root.frame.height > 0) {
      screen = { width: Math.round(root.frame.width), height: Math.round(root.frame.height) };
    }

    if (!selfClosing) stack.push(element);
  }

  return { elements: roots, screen };
}
