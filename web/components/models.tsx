"use client";

import {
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
import { apiLabels, catalogModels, providerLabels } from "../lib/types";
import type { Api, Channel, Health, ModelRoute } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  ChannelHealthBadge,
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
  ProgressBar,
  Refresh,
  Segmented,
  Switch,
  cn,
  useAction,
} from "./ui";

export type ModelSeed = { channel: string; upstream: string };

function RouteEditor({
  route,
  channels,
  seed,
  defaultPublicModel,
  onClose,
  onSaved,
}: {
  route?: ModelRoute;
  channels: Channel[];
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
  const [upstreamModel, setUpstreamModel] = useState(route?.upstream_model ?? seed?.upstream ?? "");
  const [apis, setApis] = useState<Api[]>(route?.apis ?? ["chat", "responses"]);
  const [priority, setPriority] = useState<string>(route?.priority != null ? String(route.priority) : "");
  const [weight, setWeight] = useState<string>(route?.weight != null ? String(route.weight) : "");
  const [enabled, setEnabled] = useState(route?.enabled ?? true);

  const selectedChannel = channels.find((c) => c.id === channelId);
  const catalog = catalogModels(selectedChannel?.catalog ?? []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!model.trim() || !upstreamModel.trim() || !channelId || apis.length === 0) {
      action.setError("请填写公开模型名称、选择上游渠道与至少一种协议");
      return;
    }
    await action.run(async () => {
      await api(route ? `/models/${encodeURIComponent(route.id)}` : "/models", {
        method: route ? "PUT" : "POST",
        body: {
          model: model.trim(),
          upstream_model: upstreamModel.trim(),
          channel_id: channelId,
          apis,
          enabled,
          priority: priority.trim() === "" ? null : Number(priority),
          weight: weight.trim() === "" ? null : Number(weight),
        },
      });
      toast.success("模型路由已保存");
      onSaved();
    });
  }

  return (
    <Drawer
      title={route ? "编辑模型路由" : "添加模型路由"}
      subtitle="配置公开模型名与单个上游渠道的映射与覆盖权重"
      widthClass="max-w-lg"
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
            onChange={setChannelId}
            disabled={action.busy}
            options={channels.map((c) => ({
              value: c.id,
              label: `${c.name} · ${providerLabels[c.provider]}`,
            }))}
          />
        </Field>

        <Field
          label="上游模型 ID"
          required
          hint="网关向上游发送的实际模型名。公开名称和上游 ID 均以 * 结尾时自动透传后缀。"
        >
          <Input
            list="route-catalog-suggestions"
            placeholder="输入或从目录选择上游模型 ID"
            value={upstreamModel}
            onChange={(e) => setUpstreamModel(e.target.value)}
            disabled={action.busy}
            className="mono"
          />
          <datalist id="route-catalog-suggestions">
            {catalog.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </Field>

        <Field label="支持的 API 协议" required>
          <div className="flex flex-wrap gap-2">
            {(["chat", "responses"] as Api[]).map((apiKey) => {
              const active = apis.includes(apiKey);
              return (
                <button
                  key={apiKey}
                  type="button"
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

        <div className="grid grid-cols-2 gap-3">
          <Field label="优先级覆盖（可选）" hint="留空则继承渠道优先级">
            <Input
              type="number"
              placeholder="继承渠道"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              disabled={action.busy}
            />
          </Field>
          <Field label="权重覆盖（可选）" hint="留空则继承渠道权重">
            <Input
              type="number"
              min={1}
              placeholder="继承渠道"
              value={weight}
              onChange={(e) => setWeight(e.target.value)}
              disabled={action.busy}
            />
          </Field>
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 px-4 py-3">
          <span className="text-xs font-medium text-[var(--text)]">启用此路由</span>
          <Switch checked={enabled} onChange={setEnabled} disabled={action.busy} />
        </div>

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
  const health = useResource<Health>("/health");

  const [view, setView] = useState<"grouped" | "flat">("grouped");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<
    | { kind: "create"; publicModel?: string }
    | { kind: "edit" | "delete"; route: ModelRoute }
    | undefined
  >(seed ? { kind: "create" } : undefined);

  const channelList = channels.data ?? [];
  const channelMap = useMemo(() => new Map(channelList.map((c) => [c.id, c])), [channelList]);
  const runtimeMap = health.data?.routing?.channels ?? {};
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

  // Group routes by public model name (Sub2API Composite Route style)
  const groupedModels = useMemo(() => {
    const groups = new Map<string, ModelRoute[]>();
    for (const r of matches) {
      const list = groups.get(r.model) ?? [];
      list.push(r);
      groups.set(r.model, list);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [matches]);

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
                <PanelLink href={channelList.length ? "/channels" : "/channels"}>前往渠道管理配置映射</PanelLink>
              )
            }
          />
        </Panel>
      ) : view === "grouped" ? (
        <div className="space-y-3">
          {groupedModels.map(([publicModel, groupRoutes]) => {
            const isOpen = expanded[publicModel] ?? groupedModels.length <= 12;
            const activeRoutes = groupRoutes.filter((r) => {
              const ch = channelMap.get(r.channel_id);
              return r.enabled && ch?.enabled;
            });
            const topPriority = activeRoutes.length
              ? Math.max(...activeRoutes.map((r) => r.priority ?? channelMap.get(r.channel_id)?.priority ?? 0))
              : null;
            const topTierWeightSum = activeRoutes
              .filter((r) => (r.priority ?? channelMap.get(r.channel_id)?.priority ?? 0) === topPriority)
              .reduce((sum, r) => sum + (r.weight ?? channelMap.get(r.channel_id)?.weight ?? 1), 0);

            const allApis = [...new Set(groupRoutes.flatMap((r) => r.apis))];

            return (
              <Card key={publicModel} className="overflow-hidden">
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => setExpanded((prev) => ({ ...prev, [publicModel]: !isOpen }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setExpanded((prev) => ({ ...prev, [publicModel]: !isOpen }));
                    }
                  }}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-[var(--surface)] hover:bg-[var(--surface-hover)] cursor-pointer transition-colors"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {isOpen ? (
                      <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                    )}
                    <Layers className="h-4 w-4 text-[var(--primary)] shrink-0" />
                    <strong className="text-sm font-semibold text-[var(--text)] truncate">{publicModel}</strong>
                    <div className="flex items-center gap-1">
                      {allApis.map((a) => (
                        <Badge key={a} tone="primary">
                          {a === "chat" ? "Chat" : "Responses"}
                        </Badge>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                    <Badge tone={activeRoutes.length > 0 ? "good" : "warn"}>
                      可用渠道 {activeRoutes.length} / {groupRoutes.length}
                    </Badge>
                    <Button
                      variant="outline"
                      size="xs"
                      icon={<Plus className="h-3 w-3" />}
                      onClick={() => setDialog({ kind: "create", publicModel })}
                    >
                      挂接备用渠道
                    </Button>
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[var(--border)] overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-[var(--surface-muted)]/50 text-[var(--text-muted)]">
                        <tr>
                          <th className="px-4 py-2 text-left font-medium">上游渠道</th>
                          <th className="px-4 py-2 text-left font-medium">上游模型 ID</th>
                          <th className="px-4 py-2 text-left font-medium">健康状态</th>
                          <th className="px-4 py-2 text-left font-medium">优先级 / 权重占比</th>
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
                            const rt = runtimeMap[route.channel_id];
                            const effPriority = route.priority ?? ch?.priority ?? 0;
                            const effWeight = route.weight ?? ch?.weight ?? 1;
                            const isTopTier =
                              route.enabled && ch?.enabled && topPriority !== null && effPriority === topPriority;
                            const share =
                              isTopTier && topTierWeightSum > 0 ? Math.round((effWeight / topTierWeightSum) * 100) : 0;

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
                                  <ChannelHealthBadge enabled={Boolean(ch?.enabled)} runtime={rt} />
                                </td>
                                <td className="px-4 py-2.5 min-w-[150px]">
                                  <div className="flex items-center justify-between text-[11px] tabular-nums mb-1">
                                    <span>
                                      P{effPriority} · W{effWeight}
                                    </span>
                                    <span className="text-[var(--text-muted)]">
                                      {isTopTier ? `主层级 ${share}%` : route.enabled && ch?.enabled ? "备用层" : "停用"}
                                    </span>
                                  </div>
                                  {isTopTier && <ProgressBar value={share} tone="primary" />}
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
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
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

      {(dialog?.kind === "create" || dialog?.kind === "edit") && channels.data && (
        <RouteEditor
          route={dialog.kind === "edit" ? dialog.route : undefined}
          channels={channelList}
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
