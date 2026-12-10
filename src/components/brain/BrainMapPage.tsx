import { Brain, Maximize2, Minus, Plus, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import { boundsOf, groupColor, layoutBrain, linkedTo, pageMatches, withoutFrontmatter, type BrainGraphData, type BrainLayout } from "@/lib/brain-map";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { ToolPage, ToolPageHeader, TOOL_PAGE_TITLE } from "../ToolPageShell";

type Load = { kind: "loading" } | { kind: "off" } | { kind: "copying" } | { kind: "failed" } | { kind: "ready"; layout: BrainLayout };
interface View { x: number; y: number; scale: number }

const MIN_SCALE = 0.2, MAX_SCALE = 6;
const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

export function BrainMapPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const [load, setLoad] = useState<Load>({ kind: "loading" });

  const fetchGraph = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      const status = await api<{ enabled?: boolean; ready?: boolean; cloning?: boolean }>("/api/brain");
      if (!status.enabled) return setLoad({ kind: "off" });
      if (status.cloning) return setLoad({ kind: "copying" });
      setLoad({ kind: "ready", layout: layoutBrain(await api<BrainGraphData>("/api/brain/graph")) });
    } catch {
      setLoad({ kind: "failed" });
    }
  }, []);
  useEffect(() => { void fetchGraph(); }, [fetchGraph]);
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
      </ToolPageHeader>
      <div className="flex min-h-0 flex-1" data-brain-map={load.kind}>
        {load.kind === "ready" ? (
          load.layout.nodes.length ? <BrainMap layout={load.layout} /> : <Notice title={t("brain.empty.title")} body={t("brain.empty.body")} />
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

function BrainMap({ layout }: { layout: BrainLayout }) {
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const drag = useRef<{ x: number; y: number; view: View; moved: boolean } | null>(null);

  const byPath = useMemo(() => new Map(layout.nodes.map((node) => [node.path, node])), [layout]);
  const focus = hovered ?? selected;
  const near = useMemo(() => {
    if (!focus) return null;
    const { out, back } = linkedTo(layout.links, focus);
    return new Set([focus, ...out, ...back]);
  }, [focus, layout.links]);
  const found = useMemo(() => (query.trim() ? new Set(layout.nodes.filter((node) => pageMatches(node, query)).map((node) => node.path)) : null), [layout.nodes, query]);
  const busiest = useMemo(() => new Set([...layout.nodes].filter((node) => node.degree >= 3).sort((a, b) => b.degree - a.degree).slice(0, 8).map((node) => node.path)), [layout.nodes]);

  const fit = useCallback(() => {
    if (!size.width || !size.height) return;
    const box = boundsOf(layout.nodes), pad = 48;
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

  const showLabel = (path: string) => path === focus || near?.has(path) || found?.has(path) || view.scale >= 1.4 || (!near && !found && busiest.has(path));
  const dimmed = (path: string) => (near ? !near.has(path) : found ? !found.has(path) : false);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <div ref={frame} className="relative min-h-[240px] min-w-0 flex-1 overflow-hidden bg-app">
        <svg role="img" aria-label={t("brain.mapLabel")} width={size.width} height={size.height} className="block touch-none select-none cursor-grab active:cursor-grabbing"
          onPointerDown={startPan} onPointerMove={pan} onPointerUp={endPan} onPointerCancel={() => { drag.current = null; }}>
          <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
            {layout.links.map((link) => {
              const from = byPath.get(link.from)!, to = byPath.get(link.to)!;
              const lit = focus !== null && (link.from === focus || link.to === focus);
              return <line key={`${link.from}\n${link.to}`} x1={from.x} y1={from.y} x2={to.x} y2={to.y} strokeWidth={(lit ? 1.6 : 0.8) / view.scale}
                className={lit ? "stroke-accent" : "stroke-ink-tertiary"} strokeOpacity={lit ? 0.9 : dimmed(link.from) && dimmed(link.to) ? 0.08 : 0.3} />;
            })}
            {layout.nodes.map((node) => (
              <g key={node.path} data-brain-page={node.path} className="cursor-pointer" opacity={dimmed(node.path) ? 0.25 : 1}
                onPointerEnter={() => setHovered(node.path)} onPointerLeave={() => setHovered((current) => (current === node.path ? null : current))}
                onPointerDown={(event) => event.stopPropagation()} onClick={() => setSelected(node.path)}>
                {node.path === selected && <circle cx={node.x} cy={node.y} r={node.r + 4 / view.scale} fill="none" className="stroke-accent" strokeWidth={2 / view.scale} />}
                <circle cx={node.x} cy={node.y} r={node.r} fill={groupColor(layout.groups, node.group)} className={node.always ? "stroke-ink" : "stroke-app"} strokeWidth={(node.always ? 1.5 : 1) / view.scale} />
                {showLabel(node.path) && <text x={node.x} y={node.y + node.r + 12 / view.scale} textAnchor="middle" fontSize={11 / view.scale}
                  className={`fill-ink ${node.path === focus ? "font-semibold" : ""}`} paintOrder="stroke" stroke="var(--color-app)" strokeWidth={3 / view.scale}>{node.title}</text>}
              </g>
            ))}
          </g>
        </svg>
        <div className="absolute bottom-3 left-3 flex flex-col gap-1 rounded-xl border border-hairline/40 bg-panel p-1 shadow-sm">
          <button type="button" className="ui-icon-button" aria-label={t("brain.zoomIn")} title={t("brain.zoomIn")} onClick={() => zoomAt(1.25)}><Plus size={16} /></button>
          <button type="button" className="ui-icon-button" aria-label={t("brain.zoomOut")} title={t("brain.zoomOut")} onClick={() => zoomAt(0.8)}><Minus size={16} /></button>
          <button type="button" className="ui-icon-button" aria-label={t("brain.fit")} title={t("brain.fit")} onClick={fit}><Maximize2 size={16} /></button>
        </div>
        <ul aria-label={t("brain.folders")} className="pointer-events-none absolute right-3 top-3 hidden max-w-[45%] flex-wrap justify-end gap-x-3 gap-y-1 text-[12px] text-ink-secondary sm:flex">
          {layout.groups.map((group) => (
            <li key={group || "."} className="flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: groupColor(layout.groups, group) }} />{group || t("brain.topLevel")}</li>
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
