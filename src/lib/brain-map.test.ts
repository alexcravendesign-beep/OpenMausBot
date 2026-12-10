import { describe, expect, it } from "vitest";

import { boundsOf, groupOf, layoutBrain, layoutWork, linkedTo, pageMatches, withoutFrontmatter, type BrainGraphData } from "./brain-map";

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

  it("bounds the layout's work for a large brain and still places every page", () => {
    expect(layoutWork(100)).toEqual({ rounds: 260, others: 99 });
    expect(layoutWork(300)).toEqual({ rounds: 160, others: 299 });
    for (const n of [1_000, 2_000, 10_000, 50_000]) {
      const { rounds, others } = layoutWork(n);
      expect(rounds * (others === n - 1 ? (n * others) / 2 : n * others), `${n} pages`).toBeLessThanOrEqual(12_000_000);
    }
    const pages = Array.from({ length: 3_000 }, (_, at) => page(`Group${at % 12}/p${at}.md`));
    const links = pages.slice(1).map((one, at) => ({ from: pages[at]!.path, to: one.path }));
    const started = performance.now(), big = layoutBrain({ pages, links });
    expect(performance.now() - started).toBeLessThan(5_000);
    for (const node of big.nodes) expect(Number.isFinite(node.x) && Number.isFinite(node.y)).toBe(true);
    expect(boundsOf(big.nodes).width).toBeGreaterThan(0);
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
