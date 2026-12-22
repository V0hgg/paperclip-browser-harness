import { describe, expect, it } from "vitest";
import { buildSnapshot, type AxNode } from "./snapshot.js";

describe("buildSnapshot", () => {
  it("numbers interactive nodes in tree order and keeps headings", () => {
    const nodes: AxNode[] = [
      { role: { value: "heading" }, name: { value: "Sign in" }, properties: [{ name: "level", value: { value: 1 } }] },
      { role: { value: "textbox" }, name: { value: "Email" }, backendDOMNodeId: 11 },
      { ignored: true, role: { value: "button" }, name: { value: "Hidden" }, backendDOMNodeId: 12 },
      { role: { value: "button" }, name: { value: "Continue" }, backendDOMNodeId: 13 },
      { role: { value: "paragraph" }, name: { value: "Body copy" } },
    ];
    const result = buildSnapshot(nodes);
    expect(result.entries.map((entry) => [entry.ref, entry.role, entry.name, entry.backendNodeId])).toEqual([
      ["e1", "textbox", "Email", 11],
      ["e2", "button", "Continue", 13],
    ]);
    expect(result.text).toBe(
      ["h1 Sign in", 'e1 textbox "Email"', 'e2 button "Continue"'].join("\n"),
    );
    expect(result.truncated).toBe(false);
  });

  it("skips interactive nodes without a DOM node id and keeps their text out of refs", () => {
    const nodes: AxNode[] = [
      { role: { value: "button" }, name: { value: "Detached" } },
      { role: { value: "link" }, name: { value: "Docs" }, backendDOMNodeId: 21 },
    ];
    const result = buildSnapshot(nodes);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ref: "e1", role: "link", name: "Docs" });
  });

  it("includes the current value of form fields", () => {
    const nodes: AxNode[] = [
      { role: { value: "textbox" }, name: { value: "Search" }, value: { value: "widgets" }, backendDOMNodeId: 5 },
    ];
    const result = buildSnapshot(nodes);
    expect(result.entries[0].value).toBe("widgets");
    expect(result.text).toContain('value="widgets"');
  });

  it("truncates long snapshots and says so", () => {
    const nodes: AxNode[] = Array.from({ length: 20 }, (_, index) => ({
      role: { value: "button" },
      name: { value: "Action number " + index + " with a long label" },
      backendDOMNodeId: index + 1,
    }));
    const result = buildSnapshot(nodes, { maxChars: 40 });
    expect(result.truncated).toBe(true);
    expect(result.text.endsWith("... (snapshot truncated)")).toBe(true);
    expect(result.entries).toHaveLength(20);
  });
});
