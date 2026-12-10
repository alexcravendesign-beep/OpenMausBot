import { describe, expect, it } from "vitest";

import { boundsOf, groupOf, layoutBrain, linkedTo, pageMatches, withoutFrontmatter, type BrainGraphData } from "./brain-map";

const page = (path: string, title = path, extra: Partial<BrainGraphData["pages"][number]> = {}) => ({ path, type: "note", title, summary: "", tags: [], always: false, ...extra });
const GRAPH: BrainGraphData = {
  pages: [page("MAP.md", "Map", { always: true }), page("Rules/hard-rules.md", "Hard rules"), page("Brands/acme.md", "Acme"), page("Brands/zenith.md", "Zenith"), page("Lessons/general.md", "Lessons")],
  links: [{ from: "MAP.md", to: "Rules/hard-rules.md" }, { from: "MAP.md", to: "Brands/acme.md" }, { from: "Brands/acme.md", to: "Brands/zenith.md" }, { from: "MAP.md", to: "Gone.md" }],
};

describe("the brain map", () => {
  it("places every page the same way each time, drops links to missing pages and sizes pages by their links", () => {
    const one = layoutBrain(GRAPH), two = layoutBrain(GRAPH);
    expect(one).toEqual(two);
    expect(one.links).toHaveLength(3);
    expect(one.groups).toEqual(["", "Brands", "Lessons", "Rules"]);
    for (const node of one.nodes) expect(Number.isFinite(node.x) && Number.isFinite(node.y)).toBe(true);
    const map = one.nodes.find((node) => node.path === "MAP.md")!, lessons = one.nodes.find((node) => node.path === "Lessons/general.md")!;
    expect(map.degree).toBe(2);
    expect(map.r).toBeGreaterThan(lessons.r);
    const at = (path: string) => one.nodes.find((node) => node.path === path)!;
    const gap = (a: string, b: string) => Math.hypot(at(a).x - at(b).x, at(a).y - at(b).y);
    expect(gap("Brands/acme.md", "Brands/zenith.md")).toBeLessThan(gap("Brands/zenith.md", "Lessons/general.md"));
    expect(boundsOf(one.nodes).width).toBeGreaterThan(0);
  });

  it("lists a page's links both ways, finds pages by every word, and reads a page without its frontmatter", () => {
    expect(linkedTo(GRAPH.links, "Brands/acme.md")).toEqual({ out: ["Brands/zenith.md"], back: ["MAP.md"] });
    expect(groupOf("MAP.md")).toBe("");
    expect(pageMatches(page("Brands/acme.md", "Acme chillers", { tags: ["white"] }), "acme white")).toBe(true);
    expect(pageMatches(page("Brands/acme.md", "Acme"), "acme navy")).toBe(false);
    expect(withoutFrontmatter("---\ntitle: A\n---\n\n# A\n\nBody\n")).toBe("# A\n\nBody\n");
    expect(withoutFrontmatter("# Plain\n")).toBe("# Plain\n");
  });
});
