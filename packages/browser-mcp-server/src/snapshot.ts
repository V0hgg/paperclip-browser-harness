/**
 * Turns a Chrome accessibility tree into a compact, numbered list the agent
 * can act on. Interactive nodes get a "ref" (e1, e2, ...) that the click and
 * type tools later resolve back to the underlying DOM node.
 */
export interface AxValue {
  value?: unknown;
}

export interface AxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  backendDOMNodeId?: number;
  properties?: Array<{ name?: string; value?: AxValue }>;
}

export interface SnapshotEntry {
  ref: string;
  role: string;
  name: string;
  /** Zero-based occurrence of this role+name pair in the snapshot, for re-locating after the DOM changes. */
  index: number;
  backendNodeId: number;
  value?: string;
}

export interface SnapshotResult {
  entries: SnapshotEntry[];
  text: string;
  truncated: boolean;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
]);

const STRUCTURAL_ROLES = new Set(["heading", "img"]);

const DEFAULT_MAX_CHARS = 6_000;

function textValue(value: AxValue | undefined): string {
  const raw = value?.value;
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
}

function propertyValue(node: AxNode, name: string): string {
  const property = node.properties?.find((candidate) => candidate.name === name);
  const raw = property?.value?.value;
  return raw === undefined || raw === null ? "" : String(raw);
}

export function buildSnapshot(
  nodes: AxNode[],
  options: { maxChars?: number } = {},
): SnapshotResult {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const entries: SnapshotEntry[] = [];
  const lines: string[] = [];
  const occurrences = new Map<string, number>();
  let truncated = false;

  for (const node of nodes) {
    if (node.ignored) continue;
    const role = textValue(node.role);
    if (!role) continue;
    const name = textValue(node.name);
    const backendNodeId = node.backendDOMNodeId;

    if (INTERACTIVE_ROLES.has(role) && typeof backendNodeId === "number") {
      const ref = "e" + (entries.length + 1);
      const value = textValue(node.value);
      const key = role + "\u0000" + name;
      const index = occurrences.get(key) ?? 0;
      occurrences.set(key, index + 1);
      entries.push({
        ref,
        role,
        name,
        index,
        backendNodeId,
        ...(value ? { value } : {}),
      });
      const suffix = value ? ' value="' + value + '"' : "";
      lines.push(ref + " " + role + ' "' + name + '"' + suffix);
      continue;
    }

    if (STRUCTURAL_ROLES.has(role) && name) {
      if (role === "heading") {
        const level = propertyValue(node, "level");
        lines.push((level ? "h" + level + " " : "heading ") + name);
      } else {
        lines.push('img "' + name + '"');
      }
    }
  }

  let text = lines.join("\n");
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  if (truncated) text += "\n... (snapshot truncated)";
  return { entries, text, truncated };
}
