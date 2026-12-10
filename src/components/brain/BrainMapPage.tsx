import { Brain, Maximize2, Minus, Plus, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import { useBrainEvents, type BrainEvent } from "@/lib/brain-events";
import { boundsOf, groupColor, layoutBrain, linkedTo, pageMatches, withoutFrontmatter, type BrainGraphData, type BrainLayout } from "@/lib/brain-map";
import { setBrainOn } from "@/lib/brain-on";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { ELEVATED_FLOAT } from "../elevated";
import { reducedMotion } from "../MenuMotion";
import { BrainSettings, type BrainStatus } from "./BrainSettings";
import { ToolPage, ToolPageHeader, TOOL_PAGE_TITLE } from "../ToolPageShell";

type Load = { kind: "loading" } | { kind: "off" } | { kind: "copying" } | { kind: "failed" } | { kind: "ready"; layout: BrainLayout };
interface View { x: number; y: number; scale: number }
/** One beat of the map: across the whole map when it opens or a sync lands, or out from the pages a change or a bot touched. */
interface Pulse { id: number; paths: readonly string[] | "all" }

const PULSE_MS = 1600;

const MIN_SCALE = 0.2, MAX_SCALE = 6;
const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

export function BrainMapPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [status, setShownStatus] = useState<BrainStatus | null>(null);
  const setStatus = useCallback((next: BrainStatus) => { setShownStatus(next); setBrainOn(next.enabled); }, []);
  const [tab, setTab] = useState<"map" | "settings">("map");
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const pulseId = useRef(0);

  const fetchGraph = useCallback(async (quiet = false) => {
    if (!quiet) setLoad({ kind: "loading" });
    try {
      const now = await api<BrainStatus>("/api/brain");
      setStatus(now);
      if (!now.enabled) return setLoad({ kind: "off" });
      if (now.cloning) return setLoad({ kind: "copying" });
      setLoad({ kind: "ready", layout: layoutBrain(await api<BrainGraphData>("/api/brain/graph")) });
    } catch {
      if (!quiet) setLoad({ kind: "failed" });
    }
  }, []);
  useEffect(() => { void fetchGraph(); }, [fetchGraph]);

  const pulse = useCallback((paths: Pulse["paths"]) => {
    if (reducedMotion() || document.visibilityState !== "visible") return;
    const id = ++pulseId.current;
    setPulses((current) => [...current.slice(-7), { id, paths }]);
    window.setTimeout(() => setPulses((current) => current.filter((item) => item.id !== id)), PULSE_MS);
  }, []);
  const opened = useRef(false);
  useEffect(() => {
    if (load.kind !== "ready" || opened.current) return;
    opened.current = true;
    pulse("all");
  }, [load.kind, pulse]);

  const known = load.kind === "ready" ? load.layout.nodes : null;
  useBrainEvents((event: BrainEvent) => {
    if (event.kind === "sync") {
      if (event.pulled) void fetchGraph(true);
      pulse("all");
      return;
    }
    if (event.kind !== "read" && (!known || event.paths.some((path) => !known.some((node) => node.path === path)))) void fetchGraph(true);
    else if (event.kind !== "read" && tab === "settings") void api<BrainStatus>("/api/brain").then(setStatus, () => {});
    pulse(event.paths);
  }, status?.enabled === true);
  useEffect(() => {
    if (load.kind !== "copying") return;
    const timer = window.setTimeout(() => void fetchGraph(), 3000);
    return () => window.clearTimeout(timer);
  }, [load.kind, fetchGraph]);

  return (
    <ToolPage label={t("brain.title")}>
      <ToolPageHeader backLabel={t("automations.back")} onBack={() => dispatch({ type: "showChat" })} backRef={back}>
        <h1 className={TOOL_PAGE_TITLE}>{t("brain.title")}</h1>
        {load.kind === "ready" && <span className="ml-2 text-[13px] text-ink-secondary">{load.layout.nodes.length === 1 ? t("brain.pageCountOne") : t("brain.pageCount", { count: load.layout.nodes.length })}</span>}
        {status?.enabled && (
          <div role="tablist" aria-label={t("brain.tabs")} className="ml-auto flex rounded-lg border border-hairline/40 bg-inset/60 p-0.5"
            onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setTab((current) => (current === "map" ? "settings" : "map")); } }}>
            {(["map", "settings"] as const).map((name) => (
              <button key={name} type="button" role="tab" id={`brain-tab-${name}`} aria-selected={tab === name} aria-controls="brain-tab-panel" tabIndex={tab === name ? 0 : -1} data-brain-tab={name}
                onClick={() => setTab(name)}
                className={`rounded-md px-3 py-1 text-[12px] font-medium transition-colors duration-120 motion-reduce:transition-none ${tab === name ? "bg-panel text-ink shadow-xs" : "text-ink-secondary hover:text-ink"}`}>
                {t(`brain.tab.${name}`)}
              </button>
            ))}
          </div>
        )}
      </ToolPageHeader>
      <div id="brain-tab-panel" role={status?.enabled ? "tabpanel" : undefined} aria-labelledby={status?.enabled ? `brain-tab-${tab}` : undefined} className="flex min-h-0 flex-1" data-brain-map={tab === "settings" && status?.enabled ? "settings" : load.kind}>
        {tab === "settings" && status?.enabled ? (
          <BrainSettings status={status} onStatus={setStatus} />
        ) : load.kind === "ready" ? (
          load.layout.nodes.length ? <BrainMap layout={load.layout} pulses={pulses} /> : <Notice title={t("brain.empty.title")} body={t("brain.empty.body")} />
        ) : load.kind === "off" ? (
          <Notice title={t("brain.off.title")} body={t("brain.off.body")} />
        ) : load.kind === "copying" ? (
          <Notice title={t("brain.copying.title")} body={t("brain.copying.body")} busy />
        ) : load.kind === "failed" ? (
          <Notice title={t("brain.failed")} action={<button type="button" className="ui-button mt-4" onClick={() => void fetchGraph()}>{t("common.tryAgain")}</button>} alert />
        ) : (
          <Notice title={t("brain.loading")} busy />
        )}
      </div>
    </ToolPage>
  );
}

function Notice({ title, body, action, busy = false, alert = false }: { title: string; body?: string; action?: ReactNode; busy?: boolean; alert?: boolean }) {
  return (
    <section role={alert ? "alert" : "status"} aria-busy={busy || undefined} className="m-auto max-w-sm px-6 py-16 text-center">
      <div className={`mx-auto mb-4 flex size-12 items-center justify-center rounded-2xl bg-accent/10 text-accent ${busy ? "motion-safe:animate-pulse" : ""}`}><Brain size={22} /></div>
      <h2 className="text-[17px] font-semibold text-ink">{title}</h2>
      {body && <p className="mt-2 text-[14px] leading-relaxed text-ink-secondary">{body}</p>}
      {action}
    </section>
  );
}

const MAP_MOTION = `
@keyframes brain-flow { from { stroke-dashoffset: 0.16; opacity: 1; } 85% { opacity: 1; } to { stroke-dashoffset: -1; opacity: 0; } }
@keyframes brain-wave { from { opacity: 0.5; transform: scale(0.04); } to { opacity: 0; transform: scale(1); } }
@keyframes brain-in { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: none; } }
@keyframes brain-ripple { from { opacity: 0.7; transform: scale(1); } to { opacity: 0; transform: scale(2.4); } }
[data-brain-flow] { animation: brain-flow 1.1s cubic-bezier(0.22, 1, 0.36, 1) both; }
[data-brain-wave] { transform-box: fill-box; transform-origin: center; animation: brain-wave 1.4s ease-out both; }
[data-brain-node] { transform-box: fill-box; transform-origin: center; animation: brain-in 300ms cubic-bezier(0.22, 1, 0.36, 1) both; }
[data-brain-ripple] { transform-box: fill-box; transform-origin: center; animation: brain-ripple 600ms ease-out both; }
@media (prefers-reduced-motion: reduce) { [data-brain-node] { animation: none; } [data-brain-flow], [data-brain-wave], [data-brain-ripple] { animation: none; opacity: 0; } }
:root[data-reduced-motion="true"] [data-brain-node] { animation: none; }
:root[data-reduced-motion="true"] :is([data-brain-flow], [data-brain-wave], [data-brain-ripple]) { animation: none; opacity: 0; }
`;

const gradientId = (prefix: string, groups: readonly string[], group: string) => `${prefix}-${Math.max(0, groups.indexOf(group))}`;

function curve(from: { x: number; y: number }, to: { x: number; y: number }, backwards = false): string {
  const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2, bend = 0.12;
  const control = `${mx - (to.y - from.y) * bend} ${my + (to.x - from.x) * bend}`;
  return backwards ? `M${to.x} ${to.y}Q${control} ${from.x} ${from.y}` : `M${from.x} ${from.y}Q${control} ${to.x} ${to.y}`;
}

function BrainMap({ layout, pulses }: { layout: BrainLayout; pulses: readonly Pulse[] }) {
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const drag = useRef<{ x: number; y: number; view: View; moved: boolean } | null>(null);

  const byPath = useMemo(() => new Map(layout.nodes.map((node) => [node.path, node])), [layout]);
  const focus = hovered ?? selected;
  const near = useMemo(() => {
    if (!focus) return null;
    const { out, back } = linkedTo(layout.links, focus);
    return new Set([focus, ...out, ...back]);
  }, [focus, layout.links]);
  const found = useMemo(() => {
    if (!query.trim() && group === null) return null;
    return new Set(layout.nodes.filter((node) => (group === null || node.group === group) && (!query.trim() || pageMatches(node, query))).map((node) => node.path));
  }, [layout.nodes, query, group]);
  const busiest = useMemo(() => new Set([...layout.nodes].filter((node) => node.degree >= 3).sort((a, b) => b.degree - a.degree).slice(0, 8).map((node) => node.path)), [layout.nodes]);
  const centre = useMemo(() => {
    const box = boundsOf(layout.nodes);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, reach: Math.max(box.width, box.height) / 2 || 1 };
  }, [layout.nodes]);

  const fit = useCallback(() => {
    if (!size.width || !size.height) return;
    const box = boundsOf(layout.nodes), pad = 64;
    const scale = clampScale(Math.min((size.width - pad * 2) / box.width, (size.height - pad * 2) / box.height, 2));
    setView({ scale, x: size.width / 2 - (box.x + box.width / 2) * scale, y: size.height / 2 - (box.y + box.height / 2) * scale });
  }, [layout.nodes, size.width, size.height]);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => entry && setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || !size.width) return;
    fitted.current = true;
    fit();
  }, [fit, size.width]);

  const zoomAt = useCallback((factor: number, at?: { x: number; y: number }) => {
    setView((current) => {
      const scale = clampScale(current.scale * factor), point = at ?? { x: size.width / 2, y: size.height / 2 };
      const ratio = scale / current.scale;
      return { scale, x: point.x - (point.x - current.x) * ratio, y: point.y - (point.y - current.y) * ratio };
    });
  }, [size.width, size.height]);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-brain-legend]")) return;
      event.preventDefault();
      const box = element.getBoundingClientRect();
      zoomAt(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), { x: event.clientX - box.left, y: event.clientY - box.top });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [zoomAt]);

  const startPan = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY, view, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const pan = (event: ReactPointerEvent<SVGSVGElement>) => {
    const start = drag.current;
    if (!start) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) > 3) start.moved = true;
    if (start.moved) setView({ ...start.view, x: start.view.x + dx, y: start.view.y + dy });
  };
  const endPan = (event: ReactPointerEvent<SVGSVGElement>) => {
    const start = drag.current;
    drag.current = null;
    if (start && !start.moved && event.target === event.currentTarget) setSelected(null);
  };

  const touched = useMemo(() => {
    const beats = new Map<string, number>();
    for (const beat of pulses) if (beat.paths !== "all") for (const path of beat.paths) beats.set(path, beat.id);
    return beats;
  }, [pulses]);
  const waves = pulses.filter((beat) => beat.paths === "all");

  const showLabel = (path: string) => path === focus || near?.has(path) || (query.trim() !== "" && found?.has(path)) || view.scale >= 1.4 || (!near && !found && busiest.has(path));
  const dimmed = (path: string) => path !== focus && (Boolean(near && !near.has(path)) || Boolean(found && !found.has(path)));
  const line = 1 / view.scale;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <div ref={frame} className="relative min-h-[240px] min-w-0 flex-1 overflow-hidden bg-app">
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_45%,color-mix(in_srgb,var(--color-accent)_14%,transparent),transparent_62%)]" />
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_55%,color-mix(in_srgb,var(--color-ink)_7%,transparent))]" />
        <svg role="img" aria-label={t("brain.mapLabel")} width={size.width} height={size.height} className="relative block touch-none select-none cursor-grab active:cursor-grabbing"
          onPointerDown={startPan} onPointerMove={pan} onPointerUp={endPan} onPointerCancel={() => { drag.current = null; }}>
          <style>{MAP_MOTION}</style>
          <defs>
            <pattern id="brain-grid" width={32} height={32} patternUnits="userSpaceOnUse" patternTransform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
              <circle cx={1} cy={1} r={0.9} className="fill-ink" fillOpacity={0.14} />
            </pattern>
            <filter id="brain-glow" x="-100%" y="-100%" width="300%" height="300%">
              <feGaussianBlur stdDeviation={3} result="blur" />
              <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
            </filter>
            {layout.groups.map((name) => {
              const colour = groupColor(layout.groups, name);
              return (
                <g key={name || "."}>
                  <radialGradient id={gradientId("brain-core", layout.groups, name)} cx="35%" cy="30%" r="75%">
                    <stop offset="0%" stopColor={groupColor(layout.groups, name, 88)} />
                    <stop offset="55%" stopColor={colour} />
                    <stop offset="100%" stopColor={groupColor(layout.groups, name, 34)} />
                  </radialGradient>
                  <radialGradient id={gradientId("brain-halo", layout.groups, name)}>
                    <stop offset="0%" stopColor={colour} stopOpacity={0.55} />
                    <stop offset="100%" stopColor={colour} stopOpacity={0} />
                  </radialGradient>
                </g>
              );
            })}
          </defs>
          <rect width={size.width} height={size.height} fill="url(#brain-grid)" />
          <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
            {[0.35, 0.7, 1.05].map((ring) => (
              <circle key={ring} cx={centre.x} cy={centre.y} r={centre.reach * ring} fill="none" className="stroke-accent" strokeOpacity={0.12} strokeWidth={line} strokeDasharray={`${2 * line} ${6 * line}`} />
            ))}
            {waves.map((beat) => (
              <circle key={`wave-${beat.id}`} data-brain-wave cx={centre.x} cy={centre.y} r={centre.reach * 1.1} fill="none" className="stroke-accent" strokeWidth={2 * line} filter="url(#brain-glow)" pointerEvents="none" />
            ))}
            {layout.links.map((link) => {
              const from = byPath.get(link.from)!, to = byPath.get(link.to)!;
              const lit = focus !== null && (link.from === focus || link.to === focus);
              const beat = touched.get(link.from) ?? touched.get(link.to);
              const flowKey = beat !== undefined ? `beat-${beat}` : selected !== null && (link.from === selected || link.to === selected) ? `pick-${selected}` : null;
              const outward = beat !== undefined ? touched.has(link.from) : link.from === selected;
              const faded = dimmed(link.from) && dimmed(link.to);
              const id = `brain-edge-${from.path}-${to.path}`.replace(/[^\w-]/g, "_");
              const path = curve(from, to);
              return (
                <g key={`${link.from}\n${link.to}`} pointerEvents="none">
                  <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={from.x} y1={from.y} x2={to.x} y2={to.y}>
                    <stop offset="0%" stopColor={groupColor(layout.groups, from.group)} />
                    <stop offset="100%" stopColor={groupColor(layout.groups, to.group)} />
                  </linearGradient>
                  <path d={path} fill="none" stroke={`url(#${id})`} strokeWidth={(lit ? 1.8 : 0.9) * line} strokeOpacity={lit ? 0.95 : faded ? 0.06 : 0.38}
                    filter={lit ? "url(#brain-glow)" : undefined} />
                  {flowKey && <path key={flowKey} data-brain-flow d={outward ? path : curve(from, to, true)} pathLength={1} fill="none" className="stroke-ink" strokeOpacity={0.9} strokeWidth={2 * line} strokeLinecap="round" strokeDasharray="0.16 2" filter="url(#brain-glow)" />}
                </g>
              );
            })}
            {layout.nodes.map((node) => {
              const lit = node.path === focus || node.path === selected;
              const delay = Math.round(Math.min(1, Math.hypot(node.x - centre.x, node.y - centre.y) / centre.reach) * 240);
              return (
                <g key={node.path} data-brain-page={node.path} className="cursor-pointer transition-opacity duration-150 ease-out motion-reduce:transition-none" opacity={dimmed(node.path) ? 0.18 : 1}
                  onPointerEnter={() => setHovered(node.path)} onPointerLeave={() => setHovered((current) => (current === node.path ? null : current))}
                  onPointerDown={(event) => event.stopPropagation()} onClick={() => setSelected(node.path)}>
                  <g data-brain-node style={{ animationDelay: `${delay}ms` }}>
                    <circle cx={node.x} cy={node.y} r={node.r * (lit ? 3.4 : 2.6)} fill={`url(#${gradientId("brain-halo", layout.groups, node.group)})`} pointerEvents="none" />
                    {node.always && <circle cx={node.x} cy={node.y} r={node.r + 5 * line} fill="none" stroke={groupColor(layout.groups, node.group)} strokeOpacity={0.7} strokeWidth={line} strokeDasharray={`${3 * line} ${3 * line}`} />}
                    {touched.has(node.path) && (
                      <circle key={`beat-${touched.get(node.path)}`} data-brain-ripple cx={node.x} cy={node.y} r={node.r + 2 * line} fill="none" className="stroke-accent" strokeWidth={2 * line} pointerEvents="none" />
                    )}
                    {node.path === selected && (
                      <>
                        <circle key={`ripple-${node.path}`} data-brain-ripple cx={node.x} cy={node.y} r={node.r + 2 * line} fill="none" className="stroke-accent" strokeWidth={1.5 * line} pointerEvents="none" />
                        <circle cx={node.x} cy={node.y} r={node.r + 9 * line} fill="none" className="stroke-accent" strokeWidth={1.5 * line} filter="url(#brain-glow)" />
                      </>
                    )}
                    <circle cx={node.x} cy={node.y} r={node.r + 4 * line} fill="transparent" />
                    <circle cx={node.x} cy={node.y} r={node.r} fill={`url(#${gradientId("brain-core", layout.groups, node.group)})`} stroke={groupColor(layout.groups, node.group, 80)} strokeOpacity={0.8} strokeWidth={line}
                      filter={lit ? "url(#brain-glow)" : undefined} />
                  </g>
                  {showLabel(node.path) && <text x={node.x} y={node.y + node.r + 14 * line} textAnchor="middle" fontSize={11 * line}
                    className={`fill-ink ${node.path === focus ? "font-semibold" : ""}`} paintOrder="stroke" stroke="var(--color-app)" strokeWidth={3.5 * line} strokeLinejoin="round">{node.title}</text>}
                </g>
              );
            })}
          </g>
        </svg>
        <div className={`absolute left-3 top-3 rounded-full px-3 py-1.5 font-mono text-[11px] tracking-wide text-ink-secondary ${ELEVATED_FLOAT}`}>
          {t("brain.stats", { pages: layout.nodes.length, links: layout.links.length })}
        </div>
        <div className={`absolute bottom-3 left-3 flex flex-col gap-1 rounded-full p-1 ${ELEVATED_FLOAT}`}>
          <button type="button" className="ui-icon-button" aria-label={t("brain.zoomIn")} title={t("brain.zoomIn")} onClick={() => zoomAt(1.25)}><Plus size={16} /></button>
          <button type="button" className="ui-icon-button" aria-label={t("brain.zoomOut")} title={t("brain.zoomOut")} onClick={() => zoomAt(0.8)}><Minus size={16} /></button>
          <button type="button" className="ui-icon-button" aria-label={t("brain.fit")} title={t("brain.fit")} onClick={fit}><Maximize2 size={16} /></button>
        </div>
        <ul data-brain-legend aria-label={t("brain.folders")} className={`absolute left-3 right-3 top-12 flex gap-0.5 overflow-x-auto rounded-2xl p-1 sm:left-auto sm:top-3 sm:max-w-[55%] sm:flex-wrap sm:justify-end sm:overflow-visible ${ELEVATED_FLOAT}`}>
          {layout.groups.map((name) => (
            <li key={name || "."} className="shrink-0">
              <button type="button" aria-pressed={group === name} onClick={() => setGroup((current) => (current === name ? null : name))}
                className="flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] text-ink-secondary transition-colors duration-120 hover:bg-ink/[0.06] aria-pressed:bg-ink/[0.08] aria-pressed:text-ink motion-reduce:transition-none">
                <span className="size-2 rounded-full" style={{ background: groupColor(layout.groups, name), boxShadow: `0 0 6px ${groupColor(layout.groups, name)}` }} />
                {name || t("brain.topLevel")}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <BrainSidePanel layout={layout} selected={selected} onSelect={setSelected} query={query} onQuery={setQuery} found={found} />
    </div>
  );
}

function BrainSidePanel({ layout, selected, onSelect, query, onQuery, found }: {
  layout: BrainLayout; selected: string | null; onSelect: (path: string | null) => void; query: string; onQuery: (query: string) => void; found: Set<string> | null;
}) {
  const node = selected ? layout.nodes.find((candidate) => candidate.path === selected) : undefined;
  const list = found ? layout.nodes.filter((candidate) => found.has(candidate.path)) : layout.nodes;
  return (
    <aside aria-label={node ? node.title : t("brain.allPages")} className="flex max-h-[50%] min-h-0 w-full shrink-0 flex-col border-t border-hairline/40 bg-panel md:max-h-none md:w-[340px] md:border-l md:border-t-0">
      {node ? <PageView key={node.path} layout={layout} path={node.path} onSelect={onSelect} /> : (
        <>
          <label className="m-3 flex items-center gap-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink-secondary">
            <Search size={14} aria-hidden />
            <input type="search" value={query} onChange={(event) => onQuery(event.target.value)} placeholder={t("brain.search")} aria-label={t("brain.search")}
              className="min-w-0 flex-1 bg-transparent text-ink placeholder:text-ink-secondary focus:outline-none" />
          </label>
          {list.length ? (
            <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              {list.map((candidate) => (
                <li key={candidate.path}>
                  <button type="button" className="ui-menu-row w-full text-left" onClick={() => onSelect(candidate.path)}>
                    <span className="size-2 shrink-0 rounded-full" style={{ background: groupColor(layout.groups, candidate.group) }} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] text-ink" dir="auto">{candidate.title}</span>
                      <span className="block truncate text-[12px] text-ink-tertiary" dir="auto">{candidate.path}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p role="status" className="px-4 py-6 text-center text-[13px] text-ink-secondary">{t("brain.noMatch")}</p>}
        </>
      )}
    </aside>
  );
}

function PageView({ layout, path, onSelect }: { layout: BrainLayout; path: string; onSelect: (path: string | null) => void }) {
  const node = layout.nodes.find((candidate) => candidate.path === path)!;
  const { out, back } = linkedTo(layout.links, path);
  const [text, setText] = useState<string | null | false>(null);
  useEffect(() => {
    let live = true;
    api<{ content: string }>(`/api/brain/page?path=${encodeURIComponent(path)}`)
      .then((page) => { if (live) setText(withoutFrontmatter(page.content)); }, () => { if (live) setText(false); });
    return () => { live = false; };
  }, [path]);
  const title = (target: string) => layout.nodes.find((candidate) => candidate.path === target)?.title ?? target;
  const linkList = (label: string, paths: string[]) => paths.length > 0 && (
    <section className="mt-4">
      <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-tertiary">{label}</h3>
      <ul className="mt-1 flex flex-wrap gap-1.5">
        {paths.map((target) => <li key={target}><button type="button" className="ui-chip" onClick={() => onSelect(target)} dir="auto">{title(target)}</button></li>)}
      </ul>
    </section>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-2 border-b border-hairline/40 p-4">
        <span className="mt-1.5 size-2.5 shrink-0 rounded-full" style={{ background: groupColor(layout.groups, node.group) }} />
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-[15px] font-semibold text-ink" dir="auto">{node.title}</h2>
          <p className="break-all text-[12px] text-ink-tertiary" dir="auto">{node.path}</p>
          {node.always && <span className="ui-pill mt-2 inline-flex">{t("brain.always")}</span>}
        </div>
        <button type="button" className="ui-icon-button" aria-label={t("brain.close")} title={t("brain.close")} onClick={() => onSelect(null)}><X size={16} /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {node.summary && <p className="text-[13px] text-ink-secondary" dir="auto">{node.summary}</p>}
        {linkList(t("brain.links"), out)}
        {linkList(t("brain.backlinks"), back)}
        <div className="mt-4 border-t border-hairline/40 pt-4">
          {text === null ? <p role="status" className="text-[13px] text-ink-secondary">{t("brain.loading")}</p>
            : text === false ? <p role="alert" className="text-[13px] text-ink-secondary">{t("brain.pageFailed")}</p>
            : <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed text-ink" dir="auto">{text}</pre>}
        </div>
      </div>
    </div>
  );
}
