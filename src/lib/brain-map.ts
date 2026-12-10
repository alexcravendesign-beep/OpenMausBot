export interface BrainGraphPage {
  path: string;
  type: string;
  title: string;
  summary: string;
  tags: string[];
  always: boolean;
}
export interface BrainLink { from: string; to: string }
export interface BrainGraphData { pages: BrainGraphPage[]; links: BrainLink[] }
export interface PlacedPage extends BrainGraphPage { x: number; y: number; r: number; group: string; degree: number }
export interface BrainLayout { nodes: PlacedPage[]; links: BrainLink[]; groups: string[] }

export const groupOf = (path: string) => (path.includes("/") ? path.slice(0, path.indexOf("/")) : "");

export function groupColor(groups: readonly string[], group: string, lightness = 60): string {
  const index = groups.indexOf(group);
  return index < 0 ? "var(--color-ink-tertiary)" : `hsl(${Math.round((index * 137.508 + 190) % 360)} 88% ${lightness}%)`;
}

const LAYOUT_PAIR_BUDGET = 12_000_000, LAYOUT_MIN_ROUNDS = 20;

/** How many rounds the layout runs and how many other pages push each page per round: every pair while that fits the budget, a rotating sample past it. */
export function layoutWork(n: number): { rounds: number; others: number } {
  const wanted = n > 400 ? 90 : n > 150 ? 160 : 260, pairs = (n * (n - 1)) / 2;
  if (n < 2) return { rounds: wanted, others: Math.max(n - 1, 0) };
  if (pairs * LAYOUT_MIN_ROUNDS <= LAYOUT_PAIR_BUDGET) return { rounds: Math.min(wanted, Math.floor(LAYOUT_PAIR_BUDGET / pairs)), others: n - 1 };
  return { rounds: LAYOUT_MIN_ROUNDS, others: Math.max(8, Math.min(n - 1, Math.floor(LAYOUT_PAIR_BUDGET / (LAYOUT_MIN_ROUNDS * n)))) };
}

export function layoutBrain(graph: BrainGraphData, size = 1000): BrainLayout {
  const pages = [...graph.pages].sort((a, b) => a.path.localeCompare(b.path));
  const index = new Map(pages.map((page, at) => [page.path, at]));
  const links = graph.links.filter((link) => index.has(link.from) && index.has(link.to) && link.from !== link.to);
  const degree = Array.from({ length: pages.length }, () => 0);
  for (const link of links) { degree[index.get(link.from)!]! += 1; degree[index.get(link.to)!]! += 1; }
  const groups = [...new Set(pages.map((page) => groupOf(page.path)))].sort();
  const centre = size / 2, ring = groups.length > 1 ? size * 0.3 : 0;
  const anchor = new Map(groups.map((group, at) => {
    const angle = (at / groups.length) * Math.PI * 2;
    return [group, { x: centre + Math.cos(angle) * ring, y: centre + Math.sin(angle) * ring }];
  }));
  const inGroup = new Map<string, number>();
  const x = new Float64Array(pages.length), y = new Float64Array(pages.length);
  pages.forEach((page, at) => {
    const group = groupOf(page.path), seat = inGroup.get(group) ?? 0, home = anchor.get(group)!;
    inGroup.set(group, seat + 1);
    x[at] = home.x + Math.cos(seat * 2.39996) * 14 * Math.sqrt(seat + 1);
    y[at] = home.y + Math.sin(seat * 2.39996) * 14 * Math.sqrt(seat + 1);
  });
  const n = pages.length, k = (size / Math.sqrt(Math.max(n, 1))) * 0.5;
  const { rounds, others } = layoutWork(n);
  const dx = new Float64Array(n), dy = new Float64Array(n);
  for (let round = 0; round < rounds; round++) {
    dx.fill(0); dy.fill(0);
    if (others === n - 1) {
      for (let a = 0; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
          const ex = x[a]! - x[b]!, ey = y[a]! - y[b]!, d = Math.max(Math.hypot(ex, ey), 0.5), push = (k * k) / d / d;
          dx[a]! += ex * push; dy[a]! += ey * push; dx[b]! -= ex * push; dy[b]! -= ey * push;
        }
      }
    } else {
      const step = Math.floor((n - 1) / others), scale = (n - 1) / others;
      for (let a = 0; a < n; a++) {
        for (let j = 0; j < others; j++) {
          const b = (a + 1 + ((j * step + round) % (n - 1))) % n;
          const ex = x[a]! - x[b]!, ey = y[a]! - y[b]!, d = Math.max(Math.hypot(ex, ey), 0.5), push = (scale * k * k) / d / d;
          dx[a]! += ex * push; dy[a]! += ey * push;
        }
      }
    }
    for (const link of links) {
      const a = index.get(link.from)!, b = index.get(link.to)!;
      const ex = x[a]! - x[b]!, ey = y[a]! - y[b]!, pull = Math.hypot(ex, ey) / k / Math.sqrt(Math.max(degree[a]!, degree[b]!));
      dx[a]! -= ex * pull; dy[a]! -= ey * pull; dx[b]! += ex * pull; dy[b]! += ey * pull;
    }
    const heat = (size / 12) * (1 - round / rounds) + 0.5;
    for (let at = 0; at < n; at++) {
      const home = anchor.get(groupOf(pages[at]!.path))!;
      dx[at]! += (home.x - x[at]!) * 0.06 * (k / 10) + (centre - x[at]!) * 0.01 * (k / 10);
      dy[at]! += (home.y - y[at]!) * 0.06 * (k / 10) + (centre - y[at]!) * 0.01 * (k / 10);
      const move = Math.hypot(dx[at]!, dy[at]!);
      if (move > heat) { dx[at]! *= heat / move; dy[at]! *= heat / move; }
      x[at]! += dx[at]!; y[at]! += dy[at]!;
    }
  }
  const nodes = pages.map((page, at) => ({
    ...page, x: x[at]!, y: y[at]!, group: groupOf(page.path), degree: degree[at]!,
    r: 4 + Math.min(9, Math.sqrt(degree[at]!) * 2) + (page.always ? 1.5 : 0),
  }));
  return { nodes, links, groups };
}

export function linkedTo(links: readonly BrainLink[], path: string): { out: string[]; back: string[] } {
  return { out: links.filter((link) => link.from === path).map((link) => link.to), back: links.filter((link) => link.to === path).map((link) => link.from) };
}

export function pageMatches(page: BrainGraphPage, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = `${page.title} ${page.path} ${page.summary} ${page.tags.join(" ")}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

export function withoutFrontmatter(text: string): string {
  if (!text.startsWith("---\n")) return text;
  const end = text.indexOf("\n---", 4);
  return end < 0 ? text : text.slice(end + 4).replace(/^[^\n]*\n/, "").replace(/^\s+/, "");
}

export function boundsOf(nodes: readonly PlacedPage[]): { x: number; y: number; width: number; height: number } {
  if (!nodes.length) return { x: 0, y: 0, width: 1, height: 1 };
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const node of nodes) { left = Math.min(left, node.x - node.r); top = Math.min(top, node.y - node.r); right = Math.max(right, node.x + node.r); bottom = Math.max(bottom, node.y + node.r); }
  return { x: left, y: top, width: Math.max(right - left, 1), height: Math.max(bottom - top, 1) };
}
