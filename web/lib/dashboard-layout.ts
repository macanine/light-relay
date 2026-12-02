/**
 * The dashboard as a catalog of widgets plus the operator's arrangement of them (order, width,
 * visibility). The arrangement is a per-browser preference kept in localStorage; widgets added in
 * later releases are slotted in where the default layout puts them and shown, so a new panel never
 * arrives hidden.
 */

export const dashboardColumns = 4;
export type WidgetSpan = 1 | 2 | 3 | 4;

export const widgetCatalog = [
  { id: "requests", label: "请求数", span: 2 },
  { id: "tokens", label: "Token 用量", span: 2 },
  { id: "rpm", label: "实时 RPM / TPM", span: 1 },
  { id: "cache", label: "缓存命中率", span: 1 },
  { id: "cost", label: "费用", span: 1 },
  { id: "latency", label: "首 Token 延迟", span: 1 },
  { id: "success", label: "成功率", span: 1, hidden: true },
  { id: "channels_health", label: "渠道健康", span: 1, hidden: true },
  { id: "model_trend", label: "模型 Token 趋势", span: 2 },
  { id: "model_share", label: "用量占比", span: 2 },
  { id: "traffic", label: "流量与性能趋势", span: 4 },
  { id: "channels", label: "渠道池监控", span: 4 },
  { id: "probes", label: "模型可用性", span: 4 },
  { id: "heatmap", label: "Token 活动热力图", span: 4 },
  { id: "recent", label: "最近请求", span: 4 },
] as const satisfies readonly { id: string; label: string; span: WidgetSpan; hidden?: boolean }[];

export type WidgetId = (typeof widgetCatalog)[number]["id"];
export type LayoutItem = { id: WidgetId; span: WidgetSpan; hidden: boolean };

// v2: card-style dashboard with a new default arrangement; older saved layouts are ignored.
const storageKey = "light-relay.dashboard-layout.v2";
const catalogIds = new Set<string>(widgetCatalog.map((widget) => widget.id));

export function defaultLayout(): LayoutItem[] {
  return widgetCatalog.map((widget) => ({ id: widget.id, span: widget.span, hidden: "hidden" in widget && widget.hidden }));
}

export function widgetLabel(id: WidgetId): string {
  return widgetCatalog.find((widget) => widget.id === id)?.label ?? id;
}

/** Repairs a stored layout: drops unknown ids and duplicates, clamps spans, adds new widgets. */
export function normalizeLayout(stored: unknown): LayoutItem[] {
  if (!Array.isArray(stored)) return defaultLayout();
  const seen = new Set<string>();
  const items: LayoutItem[] = [];
  for (const entry of stored) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id !== "string" || !catalogIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    const span = Number((entry as { span?: unknown }).span);
    items.push({
      id: id as WidgetId,
      span: (span >= 1 && span <= dashboardColumns ? Math.round(span) : 1) as WidgetSpan,
      hidden: (entry as { hidden?: unknown }).hidden === true,
    });
  }
  // Insert widgets the stored layout predates right after their default predecessor.
  widgetCatalog.forEach(({ id, span }, index) => {
    if (seen.has(id)) return;
    const previous = index > 0 ? widgetCatalog[index - 1].id : undefined;
    const at = previous ? items.findIndex((item) => item.id === previous) + 1 : 0;
    items.splice(at, 0, { id, span, hidden: false });
    seen.add(id);
  });
  return items;
}

export function loadLayout(): LayoutItem[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? normalizeLayout(JSON.parse(raw)) : defaultLayout();
  } catch {
    return defaultLayout();
  }
}

export function saveLayout(layout: LayoutItem[]) {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(layout));
  } catch {
    // Storage can be unavailable (private mode, blocked site data); the layout just won't persist.
  }
}

export function moveWidget(layout: LayoutItem[], id: WidgetId, step: -1 | 1): LayoutItem[] {
  const visible = layout.filter((item) => !item.hidden);
  const position = visible.findIndex((item) => item.id === id);
  const target = visible[position + step];
  if (position < 0 || !target) return layout;
  const next = [...layout];
  const from = next.findIndex((item) => item.id === id);
  const to = next.findIndex((item) => item.id === target.id);
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function updateWidget(layout: LayoutItem[], id: WidgetId, change: Partial<Omit<LayoutItem, "id">>): LayoutItem[] {
  return layout.map((item) => (item.id === id ? { ...item, ...change } : item));
}
