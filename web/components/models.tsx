"use client";

import {
  Activity,
  ChevronDown,
  ChevronRight,
  Layers,
  List,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useApi, useResource } from "../lib/api";
import { apiLabels, catalogModels, percentFormat, providerLabels } from "../lib/types";
import type { Api, Channel, Health, ModelRoute } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  DeleteDialog,
  Drawer,
  Empty,
  Enabled,
  ErrorBox,
  Field,
  Input,
  Loading,
  NativeSelect,
  Panel,
  PanelLink,
  Refresh,
  Segmented,
  Switch,
  cn,
  useAction,
} from "./ui";
import { ProbeDrawer, RouteProbeSummary } from "./model-health";

export type ModelSeed = { channel: string; upstream: string };

const routeApis: Api[] = ["chat", "responses"];
const shareColors = ["var(--primary)", "var(--success)", "var(--warning)", "var(--text-secondary)"];

function RouteShares({ routes, channels, editedId }: {
  routes: ModelRoute[];
  channels: Map<string, Channel>;
  editedId?: string;
}) {
  const configured = routes.flatMap((route) => {
    const channel = channels.get(route.channel_id);
    if (!route.enabled || !channel?.enabled || channel.max_concurrency <= 0) return [];
    const weight = route.weight ?? channel.weight;
    if (weight <= 0) return [];
    return [{ route, channel, weight, priority: route.priority ?? channel.priority }];
  });

  return (
    <section aria-label="路由权重分布" className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 p-3.5 sm:p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="text-sm font-semibold">{editedId ? "权重预览" : "路由权重分布"}</h4>
        <p className="text-xs text-[var(--text-muted)]">同优先级按权重分配，实际流量受亲和、健康和并发影响。</p>
      </div>
      {!configured.length && <p className="text-xs text-[var(--text-muted)]">当前没有参与分流的路由。</p>}
      {routeApis.map((api) => {
        const byPriority = new Map<number, typeof configured>();
        for (const entry of configured) {
          if (!entry.route.apis.includes(api)) continue;
          const tier = byPriority.get(entry.priority);
          if (tier) tier.push(entry);
          else byPriority.set(entry.priority, [entry]);
        }
        if (!byPriority.size) return null;
        return (
          <div key={api} className="space-y-2">
            <h5 className="text-xs font-semibold text-[var(--text-secondary)]">{apiLabels[api]}</h5>
            {[...byPriority.entries()].sort(([a], [b]) => b - a).map(([priority, entries], tierIndex) => {
              const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
              return (
                <div key={priority} className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3">
                  <div className="flex items-center gap-2 text-xs">
                    <Badge tone={tierIndex === 0 ? "primary" : "neutral"}>{tierIndex === 0 ? "主用" : "备用"}</Badge>
                    <span className="text-[var(--text-muted)]">优先级 {priority}</span>
                  </div>
                  <div aria-hidden="true" className="flex h-2.5 w-full gap-px overflow-hidden rounded-full bg-[var(--surface-muted)]">
                    {entries.map(({ route, weight }, index) => (
                      <span key={route.id} style={{ flexGrow: weight, flexBasis: 0, backgroundColor: shareColors[index % shareColors.length] }} />
                    ))}
                  </div>
                  <ul className="grid gap-1.5 text-xs sm:grid-cols-2">
                    {entries.map(({ route, channel, weight }, index) => (
                      <li key={route.id} className={cn("flex min-w-0 items-center justify-between gap-2 rounded-md px-1.5 py-1", route.id === editedId && "bg-[var(--primary-soft)]")}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: shareColors[index % shareColors.length] }} />
                          <span className="min-w-0 break-words">{channel.name}<span className="text-[var(--text-muted)]"> · {route.upstream_model}</span></span>
                        </span>
                        <span className="shrink-0 tabular-nums">
                          <span className="mr-2 text-[var(--text-muted)]">权重 {weight}</span>
                          <strong>{percentFormat.format(weight / total)}</strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}

function RouteEditor({
  route,
  channels,
  channelMap,
  routes,
  seed,
  defaultPublicModel,
  onClose,
  onSaved,
}: {
  route?: ModelRoute;
  channels: Channel[];
  channelMap: Map<string, Channel>;
  routes: ModelRoute[];
  seed?: ModelSeed;
  defaultPublicModel?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const api = useApi();
  const action = useAction();

  const initialChannel =
    route?.channel_id ??
    (seed ? channels.find(({ id }) => id === seed.channel)?.id : undefined) ??
    channels[0]?.id ??
    "";

  const [model, setModel] = useState(route?.model ?? defaultPublicModel ?? seed?.upstream ?? "");
  const [channelId, setChannelId] = useState(initialChannel);
  const [upstreamModel, setUpstreamModel] = useState(route?.upstream_model ?? (seed?.channel === initialChannel ? seed?.upstream ?? "" : ""));
  const [apis, setApis] = useState<Api[]>(route?.apis ?? ["chat", "responses"]);
  const [priority, setPriority] = useState<string>(route?.priority != null ? String(route.priority) : "");
  const [weight, setWeight] = useState<string>(route?.weight != null ? String(route.weight) : "");
  const [enabled, setEnabled] = useState(route?.enabled ?? true);

  const selectedChannel = channelMap.get(channelId);
  const catalog = catalogModels(selectedChannel?.catalog ?? []);
  const numericPriority = priority.trim() === "" ? null : Number(priority);
  const numericWeight = weight.trim() === "" ? null : Number(weight);
  const validPriority = numericPriority === null || (Number.isInteger(numericPriority) && numericPriority >= -2147483648 && numericPriority <= 2147483647);
  const validWeight = numericWeight === null || (Number.isInteger(numericWeight) && numericWeight >= 1 && numericWeight <= 4294967295);
  const draft: ModelRoute = {
    id: route?.id ?? "new-route",
    model: model.trim(), upstream_model: upstreamModel.trim(), channel_id: channelId,
    apis, enabled, priority: validPriority ? numericPriority : null, weight: validWeight ? numericWeight : null,
  };
  const previewRoutes = routes.filter((item) => item.model === draft.model && item.id !== route?.id);
  if (draft.upstream_model && selectedChannel && validPriority && validWeight) previewRoutes.push(draft);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.model || !draft.upstream_model || !selectedChannel || apis.length === 0) {
      action.setError("请填写公开模型名称、选择上游渠道与至少一种协议");
      return;
    }
    if (!validPriority || !validWeight) {
      action.setError("优先级须为整数，权重须为正整数");
      return;
    }
    await action.run(async () => {
      await api(route ? `/models/${encodeURIComponent(route.id)}` : "/models", {
        method: route ? "PUT" : "POST",
        body: {
          model: draft.model,
          upstream_model: draft.upstream_model,
          channel_id: draft.channel_id,
          apis: draft.apis,
          enabled: draft.enabled,
          priority: draft.priority,
          weight: draft.weight,
        },
      });
      toast.success("模型路由已保存");
      onSaved();
    });
  }

  return (
    <Drawer
      title={route ? "编辑模型路由" : "添加模型路由"}
      subtitle="选择上游、协议与同层流量权重"
      widthClass="max-w-2xl"
      onClose={() => {
        if (!action.busy) onClose();
      }}
      footer={
        <>
          <Button variant="outline" disabled={action.busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form="route-editor-form" variant="primary" loading={action.busy} disabled={!channels.length}>
            保存路由
          </Button>
        </>
      }
    >
      <form id="route-editor-form" onSubmit={(e) => void submit(e)} className="space-y-4">
        {!channels.length && (
          <div className="rounded-xl border border-[var(--primary-border)] bg-[var(--primary-soft)] p-3 text-xs flex items-center justify-between">
            <span>请先配置至少一个上游渠道</span>
            <PanelLink href="/channels">去配置</PanelLink>
          </div>
        )}

        <Field label="公开模型名称" required hint="客户端在请求体的 model 字段中使用此名称，支持末尾 * 通配。">
          <Input
            placeholder="例如 gpt-4o 或 deepseek-*"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={action.busy}
          />
        </Field>

        <Field label="目标上游渠道" required>
          <NativeSelect
            value={channelId}
            onChange={(id) => {
              setChannelId(id);
              setUpstreamModel("");
            }}
            disabled={action.busy}
            options={channels.map((c) => ({
              value: c.id,
              label: `${c.name} · ${providerLabels[c.provider]}`,
            }))}
          />
        </Field>

        {catalog.length > 0 && (
          <Field label="从渠道目录选择模型">
            <NativeSelect
              value={catalog.includes(upstreamModel) ? upstreamModel : ""}
              placeholder="选择目录模型…"
              onChange={setUpstreamModel}
              disabled={action.busy}
              options={catalog.map((value) => ({ value, label: value }))}
            />
          </Field>
        )}
        <Field label="上游模型 ID" required hint="公开名称和上游 ID 均以 * 结尾时，网关会保留匹配的后缀。">
          <Input
            placeholder="输入模型 ID 或从渠道目录选择"
            value={upstreamModel}
            onChange={(e) => setUpstreamModel(e.target.value)}
            disabled={action.busy || !selectedChannel}
            className="mono"
          />
        </Field>

        <Field label="支持的 API 协议" required>
          <div className="flex flex-wrap gap-2">
            {routeApis.map((apiKey) => {
              const active = apis.includes(apiKey);
              return (
                <button
                  key={apiKey}
                  type="button"
                  aria-pressed={active}
                  disabled={action.busy}
                  onClick={() =>
                    setApis((prev) =>
                      prev.includes(apiKey) ? prev.filter((x) => x !== apiKey) : [...prev, apiKey],
                    )
                  }
                  className={cn(
                    "px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer transition-colors",
                    active
                      ? "bg-[var(--primary-soft)] border-[var(--primary-border)] text-[var(--primary)]"
                      : "bg-[var(--surface-muted)] border-[var(--border)] text-[var(--text-muted)]",
                  )}
                >
                  {apiLabels[apiKey]}
                </button>
              );
            })}
          </div>
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="优先级" hint="数字越大越优先，同优先级按权重分流。">
            <Input
              type="number"
              min={-2147483648}
              max={2147483647}
              placeholder={`继承渠道 ${selectedChannel?.priority ?? "–"}`}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              disabled={action.busy}
            />
          </Field>
          <Field label="权重" hint="留空继承渠道权重，可在下方预览同层占比。">
            <Input
              type="number"
              min={1}
              max={4294967295}
              placeholder={`继承渠道 ${selectedChannel?.weight ?? "–"}`}
              value={weight}
              onChange={(e) => setWeight(e.target.value)}
              disabled={action.busy}
            />
          </Field>
        </div>
        {(priority !== "" || weight !== "") && (
          <Button variant="ghost" size="xs" disabled={action.busy} onClick={() => { setPriority(""); setWeight(""); }}>
            恢复继承渠道设置
          </Button>
        )}

        <div className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 px-4 py-3">
          <span className="text-xs font-medium text-[var(--text)]">启用此路由</span>
          <Switch checked={enabled} onChange={setEnabled} disabled={action.busy} />
        </div>
        {draft.model && <RouteShares routes={previewRoutes} channels={channelMap} editedId={draft.id} />}

        <ErrorBox>{action.error}</ErrorBox>
      </form>
    </Drawer>
  );
}

export function Models({ seed }: { seed?: ModelSeed }) {
  const router = useRouter();
  const api = useApi();
  const action = useAction();
  const routes = useResource<ModelRoute[]>("/models");
  const channels = useResource<Channel[]>("/channels");
  const health = useResource<Health>("/health?probes=1");

  const [view, setView] = useState<"grouped" | "flat">("grouped");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [probe, setProbe] = useState<{ title: string; routes: ModelRoute[] }>();
  const [dialog, setDialog] = useState<
    | { kind: "create"; publicModel?: string }
    | { kind: "edit" | "delete"; route: ModelRoute }
    | undefined
  >(seed ? { kind: "create" } : undefined);

  const channelList = channels.data ?? [];
  const channelMap = useMemo(() => new Map(channelList.map((c) => [c.id, c])), [channelList]);
  const data = routes.data ?? [];

  const term = search.trim().toLowerCase();
  const matches = useMemo(
    () =>
      data.filter((route) => {
        const chName = channelMap.get(route.channel_id)?.name ?? route.channel_id;
        return [route.model, route.upstream_model, chName].some((item) => item.toLowerCase().includes(term));
      }),
    [data, channelMap, term],
  );

  const visibleModels = new Set(matches.map((route) => route.model));
  const groupedModels = useMemo(() => {
    const groups = new Map<string, ModelRoute[]>();
    for (const r of data) {
      const list = groups.get(r.model) ?? [];
      list.push(r);
      groups.set(r.model, list);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [data]);
  const visibleGroups = groupedModels.filter(([model]) => visibleModels.has(model));

  function close() {
    setDialog(undefined);
    if (seed) router.replace("/models");
  }

  function refreshAll() {
    routes.refresh();
    channels.refresh();
    health.refresh();
  }

  async function quickToggleRoute(route: ModelRoute) {
    await action.run(async () => {
      await api(`/models/${encodeURIComponent(route.id)}`, {
        method: "PUT",
        body: { enabled: !route.enabled },
      });
      routes.refresh();
      toast.success(route.enabled ? `已停用 ${route.model}` : `已启用 ${route.model}`);
    });
  }

  async function batchDeleteSelected() {
    const ids = [...selectedIds];
    if (!ids.length) return;
    await action.run(async () => {
      await Promise.all(ids.map((id) => api(`/models/${encodeURIComponent(id)}`, { method: "DELETE" })));
      setSelectedIds(new Set());
      routes.refresh();
      toast.success(`已删除 ${ids.length} 条模型路由`);
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[240px]">
          <div className="w-full sm:w-80">
            <Input
              icon={<Search className="h-3.5 w-3.5" />}
              placeholder="搜索公开模型、上游模型或渠道…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Segmented
            aria-label="视图模式"
            value={view}
            onChange={(v) => setView(v as "grouped" | "flat")}
            options={[
              { label: "聚合视图", value: "grouped" },
              { label: "明细列表", value: "flat" },
            ]}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view === "flat" && selectedIds.size > 0 && (
            <Button
              variant="danger"
              size="sm"
              loading={action.busy}
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={() => void batchDeleteSelected()}
            >
              删除已选 ({selectedIds.size})
            </Button>
          )}
          <Refresh loading={routes.loading || channels.loading} onClick={refreshAll} />
          <Button
            variant="primary"
            size="sm"
            disabled={!channelList.length}
            icon={<Plus className="h-3.5 w-3.5" />}
            onClick={() => setDialog({ kind: "create" })}
          >
            添加路由
          </Button>
        </div>
      </div>

      <ErrorBox>{routes.error || channels.error || action.error}</ErrorBox>

      {routes.loading && !routes.data ? (
        <Loading />
      ) : matches.length === 0 ? (
        <Panel title="模型路由" detail="0 个公开模型">
          <Empty
            title={data.length ? "没有匹配的模型路由" : "尚未配置模型路由"}
            description="建议前往「渠道管理」打开渠道抽屉的「模型与映射」批量勾选或导入，也可直接在此手动添加。"
            action={
              !data.length && (
                <PanelLink href={channelList.length ? "/channels" : "/channels?new=1"}>前往渠道管理配置映射</PanelLink>
              )
            }
          />
        </Panel>
      ) : view === "grouped" ? (
        <div className="space-y-3">
          {visibleGroups.map(([publicModel, groupRoutes]) => {
            // Expanded cards are tall; only auto-expand when the list is short enough to scan.
            const isOpen = expanded[publicModel] ?? visibleGroups.length <= 6;
            const activeRoutes = groupRoutes.filter((r) => {
              const ch = channelMap.get(r.channel_id);
              return r.enabled && ch?.enabled;
            });

            const allApis = [...new Set(groupRoutes.flatMap((r) => r.apis))];

            return (
              <Card key={publicModel} className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-4">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded((prev) => ({ ...prev, [publicModel]: !isOpen }))}
                    className="flex min-h-10 min-w-0 flex-1 flex-wrap items-center gap-2 rounded-lg px-2 text-left hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--primary)]"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                    )}
                    <Layers className="h-4 w-4 text-[var(--primary)] shrink-0" />
                    <strong className="text-sm font-semibold text-[var(--text)] truncate">{publicModel}</strong>
                    <span className="flex flex-wrap items-center gap-1">
                      {allApis.map((a) => (
                        <Badge key={a} tone="primary">
                          {a === "chat" ? "Chat" : "Responses"}
                        </Badge>
                      ))}
                    </span>
                  </button>

                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={activeRoutes.length > 0 ? "good" : "warn"}>
                      启用路由 {activeRoutes.length} / {groupRoutes.length}
                    </Badge>
                    <RouteProbeSummary routes={groupRoutes} channels={channelMap} health={health.data} />
                    <Button variant="outline" size="xs" disabled={activeRoutes.length === 0} icon={<Activity className="h-3 w-3" />} onClick={() => setProbe({ title: `模型检测 · ${publicModel}`, routes: groupRoutes })}>
                      检测模型
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      icon={<Plus className="h-3 w-3" />}
                      onClick={() => setDialog({ kind: "create", publicModel })}
                    >
                      添加渠道
                    </Button>
                  </div>
                </div>

                {isOpen && (
                  <div className="space-y-3 border-t border-[var(--border)] p-3 sm:p-4">
                    {/* A share chart for a single route is always 100% and only adds noise. */}
                    {groupRoutes.length > 1 && <RouteShares routes={groupRoutes} channels={channelMap} />}
                    <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                    <table className="w-full text-xs">
                      <thead className="bg-[var(--surface-muted)]/50 text-[var(--text-muted)]">
                        <tr>
                          <th className="px-4 py-2 text-left font-medium">上游渠道</th>
                          <th className="px-4 py-2 text-left font-medium">上游模型 ID</th>
                          <th className="px-4 py-2 text-left font-medium">健康状态</th>
                          <th className="px-4 py-2 text-left font-medium">优先级 / 权重</th>
                          <th className="px-4 py-2 text-left font-medium">协议</th>
                          <th className="px-4 py-2 text-center font-medium">状态</th>
                          <th className="px-4 py-2 text-right font-medium">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {groupRoutes
                          .slice()
                          .sort((a, b) => {
                            const pa = a.priority ?? channelMap.get(a.channel_id)?.priority ?? 0;
                            const pb = b.priority ?? channelMap.get(b.channel_id)?.priority ?? 0;
                            return pb - pa;
                          })
                          .map((route) => {
                            const ch = channelMap.get(route.channel_id);
                            const effPriority = route.priority ?? ch?.priority ?? 0;
                            const effWeight = route.weight ?? ch?.weight ?? 1;

                            return (
                              <tr key={route.id} className="hover:bg-[var(--surface-hover)]">
                                <td className="px-4 py-2.5">
                                  <div className="font-medium text-[var(--text)]">{ch?.name ?? route.channel_id}</div>
                                  {ch && (
                                    <div className="text-[11px] text-[var(--text-muted)]">
                                      {providerLabels[ch.provider]}
                                    </div>
                                  )}
                                </td>
                                <td className="px-4 py-2.5">
                                  <code className="mono text-[var(--text-secondary)]">{route.upstream_model}</code>
                                </td>
                                <td className="px-4 py-2.5">
                                  <RouteProbeSummary routes={[route]} channels={channelMap} health={health.data} />
                                </td>
                                <td className="px-4 py-2.5 min-w-[150px]">
                                  <div className="text-[11px] tabular-nums">
                                    {effPriority} / {effWeight}
                                    {(route.priority == null || route.weight == null) && (
                                      <span className="ml-1 text-[var(--text-muted)]">
                                        · {route.priority == null && route.weight == null ? "继承渠道" : route.priority == null ? "优先级继承" : "权重继承"}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="px-4 py-2.5">
                                  <div className="flex items-center gap-1">
                                    {route.apis.map((id) => (
                                      <Badge key={id}>{id === "chat" ? "Chat" : "Resp"}</Badge>
                                    ))}
                                  </div>
                                </td>
                                <td className="px-4 py-2.5 text-center">
                                  <Switch
                                    checked={route.enabled}
                                    onChange={() => void quickToggleRoute(route)}
                                    aria-label={`切换 ${route.model} 路由状态`}
                                  />
                                </td>
                                <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                  <Button variant="ghost" size="xs" disabled={!route.enabled || !ch?.enabled} onClick={() => setProbe({ title: `路由检测 · ${route.model}`, routes: [route] })}>
                                    检测
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => setDialog({ kind: "edit", route })}
                                  >
                                    编辑
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    aria-label="删除路由"
                                    onClick={() => setDialog({ kind: "delete", route })}
                                    icon={<Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />}
                                  />
                                </td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                    </div>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      ) : (
        <Panel
          title={
            <span className="inline-flex items-center gap-1.5">
              <List className="h-4 w-4 text-[var(--text-muted)]" />
              <span>全量模型路由明细</span>
            </span>
          }
          detail={`${groupedModels.length} 个公开模型 · ${matches.length} 条路由`}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2.5 text-left w-8">
                    <input
                      type="checkbox"
                      aria-label="全选"
                      checked={matches.length > 0 && selectedIds.size === matches.length}
                      onChange={(e) =>
                        setSelectedIds(e.target.checked ? new Set(matches.map((r) => r.id)) : new Set())
                      }
                      className="accent-[var(--primary)]"
                    />
                  </th>
                  <th className="px-3 py-2.5 text-left font-medium">公开模型</th>
                  <th className="px-3 py-2.5 text-left font-medium">上游模型 / 渠道</th>
                  <th className="px-3 py-2.5 text-left font-medium">协议</th>
                  <th className="px-3 py-2.5 text-left font-medium">优先级 / 权重</th>
                  <th className="px-3 py-2.5 text-left font-medium">状态</th>
                  <th className="px-3 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {matches.map((route) => {
                  const ch = channelMap.get(route.channel_id);
                  return (
                    <tr key={route.id} className="hover:bg-[var(--surface-hover)]">
                      <td className="px-3 py-2.5">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(route.id)}
                          onChange={(e) => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(route.id);
                              else next.delete(route.id);
                              return next;
                            });
                          }}
                          className="accent-[var(--primary)]"
                        />
                      </td>
                      <td className="px-3 py-2.5 font-semibold text-[var(--text)]">{route.model}</td>
                      <td className="px-3 py-2.5">
                        <code className="mono text-[var(--text-secondary)]">{route.upstream_model}</code>
                        <div className="text-[11px] text-[var(--text-muted)]">{ch?.name ?? route.channel_id}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-1">
                          {route.apis.map((id) => (
                            <Badge key={id}>{apiLabels[id]}</Badge>
                          ))}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 tabular-nums text-[var(--text-secondary)]">
                        {route.priority ?? "继承"} / {route.weight ?? "继承"}
                      </td>
                      <td className="px-3 py-2.5">
                        <Enabled enabled={route.enabled} />
                        <div className="mt-1"><RouteProbeSummary routes={[route]} channels={channelMap} health={health.data} /></div>
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <Button variant="ghost" size="xs" disabled={!route.enabled || !ch?.enabled} onClick={() => setProbe({ title: `路由检测 · ${route.model}`, routes: [route] })}>
                          检测
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => setDialog({ kind: "edit", route })}>
                          编辑
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={`删除 ${route.model} 路由`}
                          onClick={() => setDialog({ kind: "delete", route })}
                          icon={<Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {probe && <ProbeDrawer {...probe} channels={channelList} health={health.data} onRefresh={health.refresh} onClose={() => setProbe(undefined)} />}

      {(dialog?.kind === "create" || dialog?.kind === "edit") && channels.data && (
        <RouteEditor
          route={dialog.kind === "edit" ? dialog.route : undefined}
          channels={channelList}
          channelMap={channelMap}
          routes={data}
          seed={seed}
          defaultPublicModel={dialog.kind === "create" ? dialog.publicModel : undefined}
          onClose={close}
          onSaved={() => {
            close();
            refreshAll();
          }}
        />
      )}

      {dialog?.kind === "delete" && (
        <DeleteDialog
          item={`${dialog.route.model} → ${dialog.route.upstream_model}`}
          onClose={close}
          remove={async () => {
            await api(`/models/${encodeURIComponent(dialog.route.id)}`, { method: "DELETE" });
            close();
            refreshAll();
            toast.success("模型路由已删除");
          }}
        />
      )}
    </div>
  );
}
