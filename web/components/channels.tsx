"use client";

import {
  Activity,
  BookOpen,
  CircleGauge,
  Code2,
  Ellipsis,
  Layers,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Wand2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { errorMessage, useApi, useResource } from "../lib/api";
import {
  apiLabels,
  catalogEntries,
  catalogModels,
  formatDate,
  formatMs,
  formatCompact,
  formatCooldown,
  formatCost,
  formatNumber,
  label,
  percentFormat,
  providerDefaultUrls,
  providerLabels,
} from "../lib/types";
import type { Api, Channel, ChannelRuntimeStatus, Data, Health, ModelRoute, Provider, UpstreamKey } from "../lib/types";
import { ChannelProbeSummary, ProbeDrawer } from "./model-health";
import {
  Badge,
  Button,
  ChannelHealthBadge,
  DeleteDialog,
  Details,
  Drawer,
  DropdownMenu,
  Empty,
  ErrorBox,
  Field,
  Input,
  Loading,
  Modal,
  NativeSelect,
  Notice,
  Panel,
  ProgressBar,
  Refresh,
  Switch,
  Tabs,
  Textarea,
  cn,
  useAction,
} from "./ui";

const providerOptions = (Object.entries(providerLabels) as [Provider, string][]).map(([value, label]) => ({
  value,
  label,
}));

type DraftRoute = {
  id?: string;
  model: string;
  upstream_model: string;
  apis: Api[];
  enabled: boolean;
  priority: number | null;
  weight: number | null;
};

type ProbeCheck = {
  ok?: boolean;
  supported?: boolean;
  status?: number;
  elapsed_ms?: number;
  first_payload_ms?: number;
  count?: number;
  error?: string;
};

type ProbeReport = {
  model_listing?: ProbeCheck;
  usage_limit?: ProbeCheck;
  chat?: { non_stream?: ProbeCheck; stream?: ProbeCheck };
  responses?: { non_stream?: ProbeCheck; stream?: ProbeCheck };
};

function ProbeResults({ result }: { result: ProbeReport }) {
  const checks = [
    ["模型列表", result.model_listing],
    ["账号用量限制", result.usage_limit],
    ["Chat 非流式", result.chat?.non_stream],
    ["Chat 流式", result.chat?.stream],
    ["Responses 非流式", result.responses?.non_stream],
    ["Responses 流式", result.responses?.stream],
  ] as const;

  return (
    <div className="space-y-3">
      <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] overflow-hidden">
        {checks.map(([name, check]) =>
          check ? (
            <div key={name} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs bg-[var(--surface)]">
              <span className="font-medium text-[var(--text)]">{name}</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone={check.supported === false ? "neutral" : check.ok ? "good" : "bad"}>
                  {check.supported === false ? "不支持" : check.ok ? "通过" : "失败"}
                </Badge>
                {check.count != null && <Badge>{formatNumber(check.count)} 个模型</Badge>}
                {check.status != null && <Badge>HTTP {check.status}</Badge>}
                {check.elapsed_ms != null && <Badge>{formatMs(check.elapsed_ms)}</Badge>}
                {check.first_payload_ms != null && <Badge>TTFB {formatMs(check.first_payload_ms)}</Badge>}
              </div>
              {check.error && <div className="w-full text-[11px] text-[var(--danger)] mt-1">{check.error}</div>}
            </div>
          ) : null,
        )}
      </div>
      <Details value={result} title="完整诊断 JSON" />
    </div>
  );
}

function useModelDiscovery() {
  const api = useApi();
  const request = useRef<AbortController | undefined>(undefined);
  const [state, setState] = useState<{ busy?: boolean; models?: string[]; error?: string }>({});
  useEffect(() => () => request.current?.abort(), []);

  function reset() {
    request.current?.abort();
    setState({});
  }

  async function fetchModels(
    connection: { provider: Provider; base_url: string; key?: string },
    channelId?: string,
  ): Promise<string[] | undefined> {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setState((prev) => ({ models: prev.models, busy: true }));
    try {
      const { models } = await api<{ models: string[] }>("/channel-models", {
        method: "POST",
        body: { ...connection, channel_id: channelId },
        signal: controller.signal,
      });
      const sorted = catalogModels(models);
      if (controller.signal.aborted) return undefined;
      setState({ models: sorted });
      return sorted;
    } catch (err) {
      if (!controller.signal.aborted) {
        setState((prev) => ({ models: prev.models, error: errorMessage(err) }));
      }
      return undefined;
    }
  }

  return { ...state, reset, fetchModels };
}

function JsonMappingModal({
  routes,
  onApply,
  onClose,
}: {
  routes: DraftRoute[];
  onApply: (next: DraftRoute[]) => void;
  onClose: () => void;
}) {
  const initialMap = useMemo(() => {
    const obj: Record<string, string> = {};
    for (const r of routes) {
      obj[r.model] = r.upstream_model;
    }
    return JSON.stringify(obj, null, 2);
  }, [routes]);

  const [text, setText] = useState(initialMap);
  const [defaultApis, setDefaultApis] = useState<Api[]>(["chat", "responses"]);
  const [error, setError] = useState("");

  function handleApply() {
    setError("");
    if (defaultApis.length === 0) {
      setError("请至少选择一种默认 API 协议");
      return;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError("请输入有效的 JSON 对象，格式如 {\"公开模型\": \"上游模型\"}");
        return;
      }
      const existingByPair = new Map(routes.map((r) => [`${r.model}\0${r.upstream_model}`, r]));
      const next: DraftRoute[] = [];
      for (const [pub, up] of Object.entries(parsed as Record<string, unknown>)) {
        const model = pub.trim();
        const upstream = typeof up === "string" ? up.trim() : "";
        if (!model || !upstream) {
          setError(`模型映射条目「${pub}」的值必须为非空字符串`);
          return;
        }
        const prev = existingByPair.get(`${model}\0${upstream}`);
        next.push(
          prev ?? {
            model,
            upstream_model: upstream,
            apis: [...defaultApis],
            enabled: true,
            priority: null,
            weight: null,
          },
        );
      }
      onApply(next);
      onClose();
    } catch {
      setError("JSON 解析失败，请检查语法");
    }
  }

  return (
    <Modal
      title="JSON 批量模型映射"
      detail="兼容 new-api 格式：键为客户端请求的公开模型名，值为转发到上游的模型 ID，支持末尾 * 通配。"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={handleApply}>
            应用映射 ({(() => {
              try {
                const o = JSON.parse(text);
                return o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).length : 0;
              } catch {
                return "?";
              }
            })()} 条)
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-[var(--text-secondary)] font-medium">新增映射默认 API：</span>
          <div className="flex items-center gap-1.5">
            {(["chat", "responses"] as Api[]).map((apiKey) => {
              const active = defaultApis.includes(apiKey);
              return (
                <button
                  key={apiKey}
                  type="button"
                  onClick={() =>
                    setDefaultApis((prev) =>
                      prev.includes(apiKey) ? prev.filter((x) => x !== apiKey) : [...prev, apiKey],
                    )
                  }
                  className={cn(
                    "px-2.5 py-1 rounded-md border text-xs font-medium cursor-pointer transition-colors",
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
        </div>
        <Textarea
          rows={10}
          spellCheck={false}
          className="mono text-xs"
          placeholder={'{\n  "gpt-4o": "gpt-4o-2024-11-20",\n  "deepseek-*": "deepseek-*"\n}'}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <ErrorBox>{error}</ErrorBox>
      </div>
    </Modal>
  );
}

function CatalogPickerModal({
  models,
  existingRoutes,
  onAdd,
  onClose,
}: {
  models: string[];
  existingRoutes: DraftRoute[];
  onAdd: (items: DraftRoute[]) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [prefix, setPrefix] = useState("");
  const [apis, setApis] = useState<Api[]>(["chat", "responses"]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const existingUpstreams = useMemo(() => new Set(existingRoutes.map((r) => r.upstream_model)), [existingRoutes]);
  const term = search.trim().toLowerCase();
  const filtered = models.filter((m) => m.toLowerCase().includes(term));

  function toggle(m: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(m)) next.delete(m);
      else next.add(m);
      return next;
    });
  }

  function selectAllFiltered() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const m of filtered) next.add(m);
      return next;
    });
  }

  function apply() {
    if (apis.length === 0) return;
    const items: DraftRoute[] = [...selected].map((up) => ({
      model: prefix ? `${prefix}${up}` : up,
      upstream_model: up,
      apis: [...apis],
      enabled: true,
      priority: null,
      weight: null,
    }));
    onAdd(items);
    onClose();
  }

  return (
    <Modal
      title="从上游目录批量添加模型"
      detail={`共发现 ${models.length} 个模型，勾选后可统一设置公开模型前缀与协议。`}
      maxWidth="max-w-xl"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={selected.size === 0 || apis.length === 0} onClick={apply}>
            导入 {selected.size} 个模型
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <Input
            icon={<Search className="h-3.5 w-3.5" />}
            placeholder="筛选模型名…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Input
            placeholder="公开模型前缀（可选，如 openai/）"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-[var(--text-muted)]">协议：</span>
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
                    "px-2 py-0.5 rounded border text-xs font-medium cursor-pointer",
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
          <div className="flex items-center gap-2">
            <button type="button" onClick={selectAllFiltered} className="text-[var(--primary)] hover:underline cursor-pointer">
              全选当前 ({filtered.length})
            </button>
            <button type="button" onClick={() => setSelected(new Set())} className="text-[var(--text-muted)] hover:underline cursor-pointer">
              清空
            </button>
          </div>
        </div>
        <div className="max-h-64 overflow-y-auto rounded-xl border border-[var(--border)] divide-y divide-[var(--border)]">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">没有匹配的模型</div>
          ) : (
            filtered.map((m) => {
              const checked = selected.has(m);
              const exists = existingUpstreams.has(m);
              return (
                <label
                  key={m}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(m)}
                      className="rounded border-[var(--border-strong)] accent-[var(--primary)]"
                    />
                    <code className="mono text-[var(--text)] truncate">{m}</code>
                  </span>
                  {exists && <Badge tone="neutral">已存在路由</Badge>}
                </label>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}

type DraftUpstreamKey = UpstreamKey | { draftId: number; name: string; key: string };

function ChannelEditor({
  channel: initialChannel,
  routes,
  initialTab = "connection",
  onClose,
  onSaved,
}: {
  channel?: Channel;
  routes: ModelRoute[];
  initialTab?: "connection" | "mapping" | "probe";
  onClose: () => void;
  onSaved: (saved: Channel) => void;
}) {
  const api = useApi();
  const saveAction = useAction();
  const testAction = useAction();
  const discovery = useModelDiscovery();

  const [savedChannel, setSavedChannel] = useState<Channel>();
  const channel = savedChannel ?? initialChannel;
  const nextKeyDraftId = useRef(0);

  const [tab, setTab] = useState<string>(initialTab);
  const [name, setName] = useState(channel?.name ?? "");
  const [provider, setProvider] = useState<Provider>(channel?.provider ?? "openai");
  const [baseUrl, setBaseUrl] = useState(channel?.base_url ?? providerDefaultUrls.openai);
  const [key, setKey] = useState("");
  const [upstreamKeys, setUpstreamKeys] = useState<DraftUpstreamKey[]>(() => channel?.upstream_keys ?? []);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [priority, setPriority] = useState(channel?.priority ?? 0);
  const [weight, setWeight] = useState(channel?.weight ?? 1);
  const [maxConcurrency, setMaxConcurrency] = useState(channel?.max_concurrency ?? 32);
  const [timeoutMs, setTimeoutMs] = useState(channel?.timeout_ms ?? 180000);
  const [connectTimeoutMs, setConnectTimeoutMs] = useState(channel?.connect_timeout_ms ?? 5000);

  const [draftRoutes, setDraftRoutes] = useState<DraftRoute[]>(() =>
    routes.map((r) => ({
      id: r.id,
      model: r.model,
      upstream_model: r.upstream_model,
      apis: [...r.apis],
      enabled: r.enabled,
      priority: r.priority,
      weight: r.weight,
    })),
  );
  const [routesDirty, setRoutesDirty] = useState(false);
  const [routeSearch, setRouteSearch] = useState("");
  const [jsonModal, setJsonModal] = useState(false);
  const [pickerModal, setPickerModal] = useState(false);

  const [probeModel, setProbeModel] = useState("");
  const [probeResult, setProbeResult] = useState<ProbeReport>();
  const [saveVerified, setSaveVerified] = useState(true);

  const busy = saveAction.busy || testAction.busy || discovery.busy;
  const sameAccount = channel?.provider === provider && channel?.base_url === baseUrl.trim() && !key.trim();
  const availableModels = discovery.models ?? (sameAccount ? catalogModels(channel?.catalog ?? []) : []);

  function handleProviderChange(nextProvider: Provider) {
    if (baseUrl.trim() === providerDefaultUrls[provider]) {
      setBaseUrl(providerDefaultUrls[nextProvider]);
    }
    setProvider(nextProvider);
    discovery.reset();
    setProbeModel("");
    setProbeResult(undefined);
  }

  function updateRoutes(updater: (prev: DraftRoute[]) => DraftRoute[]) {
    setDraftRoutes((prev) => updater(prev));
    setRoutesDirty(true);
  }

  async function handleFetchModels() {
    const conn = { provider, base_url: baseUrl.trim(), key: key.trim() || undefined };
    if (!conn.base_url) return;
    if (channel && sameAccount) {
      await saveAction.run(async () => {
        const refreshed = await api<Channel>(`/channels/${encodeURIComponent(channel.id)}/models/refresh`, {
          method: "POST",
        });
        toast.success(`已刷新并保存 ${catalogModels(refreshed.catalog).length} 个上游模型`);
      });
    }
    const models = await discovery.fetchModels(conn, channel?.id);
    if (models && !channel) {
      toast.success(`已获取 ${models.length} 个上游模型`);
    }
    // Fetching is only useful for picking routes, so go straight to the picker when none exist yet.
    if (models?.length && draftRoutes.length === 0) setPickerModal(true);
  }

  async function handleProbe() {
    setProbeResult(undefined);
    await testAction.run(async () => {
      const targetModel = probeModel.trim() || undefined;
      if (!key.trim() && channel && sameAccount) {
        const res = await api<ProbeReport>("/channel-tests", {
          method: "POST",
          body: {
            channel_id: channel.id,
            model: targetModel,
            save_verified: saveVerified,
          },
        });
        setProbeResult(res);
        return;
      }
      if (!key.trim()) {
        throw new Error("请输入上游 API 密钥以测试修改后的配置。");
      }
      const res = await api<ProbeReport>("/channel-tests", {
        method: "POST",
        body: {
          channel: {
            name: name.trim() || "Test Channel",
            provider,
            base_url: baseUrl.trim(),
            key: key.trim(),
            enabled,
            priority,
            weight,
            max_concurrency: maxConcurrency,
            timeout_ms: timeoutMs,
            connect_timeout_ms: connectTimeoutMs,
          },
          model: targetModel,
        },
      });
      setProbeResult(res);
    });
  }

  async function handleSave() {
    if (!name.trim()) {
      saveAction.setError("请输入渠道名称");
      setTab("connection");
      return;
    }
    if (!baseUrl.trim()) {
      saveAction.setError("请输入基础 URL");
      setTab("connection");
      return;
    }
    if (!channel && !key.trim()) {
      saveAction.setError("请输入上游 API 密钥");
      setTab("connection");
      return;
    }
    if (upstreamKeys.some((key) => "key" in key && !key.key.trim())) {
      saveAction.setError("请输入每个新增的上游 API 密钥");
      setTab("connection");
      return;
    }
    for (const r of draftRoutes) {
      if (!r.model.trim() || !r.upstream_model.trim() || r.apis.length === 0) {
        saveAction.setError("请完善模型映射中的公开模型名、上游模型 ID 与 API 协议");
        setTab("mapping");
        return;
      }
    }

    const savedKeys = channel?.upstream_keys ?? [];
    const keysChanged = upstreamKeys.length !== savedKeys.length || upstreamKeys.some((key, index) =>
      !("id" in key) || key.id !== savedKeys[index]?.id || key.name !== savedKeys[index]?.name,
    );

    await saveAction.run(async () => {
      const saved = await api<Channel>(channel ? `/channels/${encodeURIComponent(channel.id)}` : "/channels", {
        method: channel ? "PUT" : "POST",
        body: {
          name: name.trim(),
          provider,
          base_url: baseUrl.trim(),
          key: key.trim() || undefined,
          upstream_keys: keysChanged ? upstreamKeys.map((key) => "id" in key
            ? { id: key.id, name: key.name }
            : { key: key.key.trim(), name: key.name.trim() }) : undefined,
          enabled,
          priority,
          weight,
          max_concurrency: maxConcurrency,
          timeout_ms: timeoutMs,
          connect_timeout_ms: connectTimeoutMs,
        },
      });
      setSavedChannel(saved);
      setKey("");
      setUpstreamKeys(saved.upstream_keys ?? []);
      if (routesDirty || (!channel && draftRoutes.length > 0)) {
        setRoutesDirty(true);
        await api(`/channels/${encodeURIComponent(saved.id)}/routes`, {
          method: "PUT",
          body: {
            routes: draftRoutes.map((r) => ({
              id: r.id,
              model: r.model.trim(),
              upstream_model: r.upstream_model.trim(),
              apis: r.apis,
              enabled: r.enabled,
              priority: r.priority,
              weight: r.weight,
            })),
          },
        });
      }
      let result = saved;
      if (!channel && discovery.models?.length) {
        // The catalog fetched before the channel existed was never stored; persist it now so the
        // channel shows its models. Failure is non-fatal: the channel itself is already saved.
        try {
          result = await api<Channel>(`/channels/${encodeURIComponent(saved.id)}/models/refresh`, { method: "POST" });
        } catch (error) {
          toast.warning(`渠道已创建，但上游模型目录未能保存：${errorMessage(error)}`);
        }
      }
      toast.success(channel ? "渠道与模型映射已保存" : "渠道已创建");
      onSaved(result);
    });
  }

  function addPassthroughAll() {
    if (draftRoutes.some((r) => r.model === "*" && r.upstream_model === "*")) {
      toast.info("已存在全量透传规则 (* → *)");
      return;
    }
    updateRoutes((prev) => [
      {
        model: "*",
        upstream_model: "*",
        apis: ["chat", "responses"],
        enabled: true,
        priority: null,
        weight: null,
      },
      ...prev,
    ]);
    toast.success("已添加全量透传规则 * → *");
  }

  function closeEditor() {
    if (busy) return;
    if (savedChannel) onSaved(savedChannel);
    else onClose();
  }

  const filteredRoutes = draftRoutes.filter((r) => {
    const t = routeSearch.trim().toLowerCase();
    if (!t) return true;
    return r.model.toLowerCase().includes(t) || r.upstream_model.toLowerCase().includes(t);
  });

  return (
    <>
      <Drawer
        title={channel ? `编辑渠道 · ${channel.name}` : "添加上游渠道"}
        subtitle={channel ? `${providerLabels[channel.provider]} · ${channel.base_url}` : "配置连接、调度权重与模型映射"}
        widthClass="max-w-3xl"
        onClose={closeEditor}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={closeEditor}>
              取消
            </Button>
            <Button variant="primary" loading={saveAction.busy} disabled={testAction.busy} onClick={() => void handleSave()}>
              {routesDirty || !channel ? "保存渠道与映射" : "保存渠道"}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Tabs
            activeKey={tab}
            onChange={setTab}
            items={[
              { key: "connection", label: "连接与调度" },
              {
                key: "mapping",
                label: "模型与映射",
                badge: <Badge tone="primary">{draftRoutes.length}</Badge>,
              },
              { key: "probe", label: "连接诊断" },
            ]}
          />

          <ErrorBox>{saveAction.error}</ErrorBox>

          {tab === "connection" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <Field label="渠道名称" required>
                  <Input
                    placeholder="例如 OpenAI 主账号"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={busy}
                  />
                </Field>
                <Field label="提供商" required>
                  <NativeSelect
                    value={provider}
                    options={providerOptions}
                    onChange={(v) => handleProviderChange(v as Provider)}
                    disabled={busy}
                  />
                </Field>
              </div>

              <Field label="基础 URL" required hint="例如 https://api.openai.com/v1 或 https://api.deepseek.com">
                <Input
                  inputMode="url"
                  spellCheck={false}
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    discovery.reset();
                    setProbeResult(undefined);
                  }}
                  disabled={busy}
                />
              </Field>

              <Field
                label="主上游 API 密钥"
                required={!channel?.has_key}
                hint={channel?.has_key ? "留空则保留已保存的密钥。" : undefined}
              >
                <Input
                  type="password"
                  autoComplete="new-password"
                  placeholder={channel?.has_key ? "已配置密钥（留空保持不变）" : "sk-..."}
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value);
                    discovery.reset();
                    setProbeResult(undefined);
                  }}
                  disabled={busy}
                />
              </Field>

              <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium text-[var(--text)]">额外上游 API 密钥</div>
                  <Button
                    variant="outline"
                    disabled={busy}
                    icon={<Plus className="h-3.5 w-3.5" />}
                    onClick={() => {
                      const draftId = nextKeyDraftId.current++;
                      setUpstreamKeys((prev) => [...prev, { draftId, name: "", key: "" }]);
                    }}
                  >
                    添加密钥
                  </Button>
                </div>
                <p className="text-[11px] text-[var(--text-muted)]">
                  所有密钥共用渠道路由、权重和并发上限。会话和前缀缓存会优先复用原密钥。
                </p>
                {upstreamKeys.map((entry, index) => (
                  <div key={"id" in entry ? entry.id : entry.draftId} className="flex items-end gap-2">
                    <div className="grid grow gap-2 sm:grid-cols-2">
                      <Field label="名称（可选）">
                        <Input
                          value={entry.name}
                          disabled={busy}
                          onChange={(e) => {
                            const name = e.target.value;
                            setUpstreamKeys((prev) => prev.map((item, i) => i === index ? { ...item, name } : item));
                          }}
                        />
                      </Field>
                      {"key" in entry ? (
                        <Field label="上游 API 密钥" required>
                          <Input
                            type="password"
                            autoComplete="new-password"
                            placeholder="sk-..."
                            value={entry.key}
                            disabled={busy}
                            onChange={(e) => {
                              const key = e.target.value;
                              setUpstreamKeys((prev) => prev.map((item, i) => i === index && "key" in item ? { ...item, key } : item));
                            }}
                          />
                        </Field>
                      ) : (
                        <span className="self-end pb-2.5 text-xs text-[var(--text-muted)]">密钥已保存</span>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="md"
                      className="w-9 px-0"
                      disabled={busy}
                      aria-label={entry.name ? `移除密钥 ${entry.name}` : `移除第 ${index + 1} 个额外密钥`}
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => setUpstreamKeys((prev) => prev.filter((_, i) => i !== index))}
                    />
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 px-4 py-3">
                <div>
                  <div className="text-xs font-medium text-[var(--text)]">启用此渠道</div>
                  <div className="text-[11px] text-[var(--text-muted)]">停用后网关将立即停止向此渠道分发流量</div>
                </div>
                <Switch checked={enabled} onChange={setEnabled} disabled={busy} aria-label="启用渠道" />
              </div>

              <div className="pt-2 border-t border-[var(--border)]">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-3">
                  调度与超时参数
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <Field label="优先级 (越大越优先)">
                    <Input
                      type="number"
                      value={priority}
                      onChange={(e) => setPriority(Number(e.target.value) || 0)}
                      disabled={busy}
                    />
                  </Field>
                  <Field label="加权轮询权重">
                    <Input
                      type="number"
                      min={1}
                      value={weight}
                      onChange={(e) => setWeight(Math.max(1, Number(e.target.value) || 1))}
                      disabled={busy}
                    />
                  </Field>
                  <Field label="最大并发数">
                    <Input
                      type="number"
                      min={1}
                      value={maxConcurrency}
                      onChange={(e) => setMaxConcurrency(Math.max(1, Number(e.target.value) || 1))}
                      disabled={busy}
                    />
                  </Field>
                  <Field label="请求超时 (ms)">
                    <Input
                      type="number"
                      min={1}
                      value={timeoutMs}
                      onChange={(e) => setTimeoutMs(Math.max(1, Number(e.target.value) || 180000))}
                      disabled={busy}
                    />
                  </Field>
                  <Field label="连接超时 (ms)">
                    <Input
                      type="number"
                      min={1}
                      value={connectTimeoutMs}
                      onChange={(e) => setConnectTimeoutMs(Math.max(1, Number(e.target.value) || 5000))}
                      disabled={busy}
                    />
                  </Field>
                </div>
              </div>
            </div>
          )}

          {tab === "mapping" && (
            <div className="space-y-3.5">
              {/* Quick Actions Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    loading={discovery.busy}
                    icon={<RefreshCw className="h-3 w-3" />}
                    onClick={() => void handleFetchModels()}
                  >
                    拉取上游模型
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={availableModels.length === 0}
                    icon={<Layers className="h-3 w-3" />}
                    onClick={() => setPickerModal(true)}
                  >
                    批量勾选 ({availableModels.length})
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    icon={<Code2 className="h-3 w-3" />}
                    onClick={() => setJsonModal(true)}
                  >
                    JSON 导入/编辑
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    icon={<Wand2 className="h-3 w-3" />}
                    onClick={addPassthroughAll}
                  >
                    全量透传 (* → *)
                  </Button>
                </div>
                <Button
                  variant="primary"
                  size="xs"
                  icon={<Plus className="h-3 w-3" />}
                  onClick={() =>
                    updateRoutes((prev) => [
                      ...prev,
                      {
                        model: "",
                        upstream_model: "",
                        apis: ["chat", "responses"],
                        enabled: true,
                        priority: null,
                        weight: null,
                      },
                    ])
                  }
                >
                  添加一行
                </Button>
              </div>

              <ErrorBox>{discovery.error}</ErrorBox>

              <div className="flex items-center justify-between gap-2">
                <Input
                  icon={<Search className="h-3.5 w-3.5" />}
                  placeholder="搜索公开模型或上游模型…"
                  value={routeSearch}
                  onChange={(e) => setRouteSearch(e.target.value)}
                  className="max-w-xs h-8 text-xs"
                />
                <span className="text-[11px] text-[var(--text-muted)]">
                  共 {draftRoutes.length} 条映射 {routesDirty ? "· 未保存" : ""}
                </span>
              </div>

              {filteredRoutes.length === 0 ? (
                <Empty
                  title={draftRoutes.length ? "没有匹配的模型映射" : "尚未配置模型映射"}
                  description="可点击上方「拉取上游模型」后批量勾选，或点击「全量透传」直接转发所有模型。"
                />
              ) : (
                <div className="rounded-xl border border-[var(--border)] overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-[var(--surface-muted)]/70 text-[var(--text-muted)]">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">公开模型名称</th>
                          <th className="px-3 py-2 text-left font-medium">上游模型 ID</th>
                          <th className="px-3 py-2 text-left font-medium">协议</th>
                          <th className="px-3 py-2 text-center font-medium">启用</th>
                          <th className="px-3 py-2 text-right font-medium">删除</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {filteredRoutes.map((route) => {
                          const realIndex = draftRoutes.indexOf(route);
                          return (
                            <tr key={route.id ?? `draft-${realIndex}`} className="hover:bg-[var(--surface-hover)]">
                              <td className="px-2.5 py-2">
                                <input
                                  value={route.model}
                                  placeholder="如 gpt-4o 或 *"
                                  onChange={(e) =>
                                    updateRoutes((prev) =>
                                      prev.map((item, i) => (i === realIndex ? { ...item, model: e.target.value } : item)),
                                    )
                                  }
                                  className="h-7 w-full min-w-[130px] rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 text-xs text-[var(--text)] focus:border-[var(--primary)] focus:outline-none"
                                />
                              </td>
                              <td className="px-2.5 py-2">
                                <input
                                  list="channel-catalog-models"
                                  value={route.upstream_model}
                                  placeholder="上游真实 ID"
                                  onChange={(e) =>
                                    updateRoutes((prev) =>
                                      prev.map((item, i) =>
                                        i === realIndex ? { ...item, upstream_model: e.target.value } : item,
                                      ),
                                    )
                                  }
                                  className="mono h-7 w-full min-w-[130px] rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 text-xs text-[var(--text)] focus:border-[var(--primary)] focus:outline-none"
                                />
                              </td>
                              <td className="px-2.5 py-2">
                                <div className="flex items-center gap-1">
                                  {(["chat", "responses"] as Api[]).map((apiKey) => {
                                    const active = route.apis.includes(apiKey);
                                    return (
                                      <button
                                        key={apiKey}
                                        type="button"
                                        onClick={() =>
                                          updateRoutes((prev) =>
                                            prev.map((item, i) => {
                                              if (i !== realIndex) return item;
                                              const nextApis = active
                                                ? item.apis.filter((a) => a !== apiKey)
                                                : [...item.apis, apiKey];
                                              return { ...item, apis: nextApis.length ? nextApis : item.apis };
                                            }),
                                          )
                                        }
                                        className={cn(
                                          "px-1.5 py-0.5 rounded text-[11px] font-medium border cursor-pointer",
                                          active
                                            ? "bg-[var(--primary-soft)] border-[var(--primary-border)] text-[var(--primary)]"
                                            : "bg-[var(--surface-muted)] border-[var(--border)] text-[var(--text-muted)]",
                                        )}
                                      >
                                        {apiKey === "chat" ? "Chat" : "Resp"}
                                      </button>
                                    );
                                  })}
                                </div>
                              </td>
                              <td className="px-2.5 py-2 text-center">
                                <Switch
                                  checked={route.enabled}
                                  onChange={(checked) =>
                                    updateRoutes((prev) =>
                                      prev.map((item, i) => (i === realIndex ? { ...item, enabled: checked } : item)),
                                    )
                                  }
                                  aria-label={`启用 ${route.model}`}
                                />
                              </td>
                              <td className="px-2.5 py-2 text-right">
                                <button
                                  type="button"
                                  aria-label="删除映射"
                                  onClick={() => updateRoutes((prev) => prev.filter((_, i) => i !== realIndex))}
                                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <datalist id="channel-catalog-models">
                    {availableModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                </div>
              )}

              <p className="text-[11px] text-[var(--text-muted)]">
                提示：当公开模型名与上游模型 ID 均以 <code className="mono">*</code> 结尾时，网关会自动保留匹配到的后缀转发给上游。
              </p>
            </div>
          )}

          {tab === "probe" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-end gap-2">
              {availableModels.length > 0 && (
                <Field label="从渠道目录选择诊断模型" className="sm:w-64">
                  <NativeSelect
                    value={availableModels.includes(probeModel) ? probeModel : ""}
                    placeholder="选择目录模型…"
                    disabled={busy}
                    onChange={(value) => {
                      setProbeModel(value);
                      setProbeResult(undefined);
                    }}
                    options={availableModels.map((value) => ({ value, label: value }))}
                  />
                </Field>
              )}
                <Field label="诊断模型（可选）" className="flex-1 min-w-[220px]">
                  <Input
                    placeholder="输入模型 ID"
                    value={probeModel}
                    disabled={busy}
                    onChange={(e) => {
                      setProbeModel(e.target.value);
                      setProbeResult(undefined);
                    }}
                  />
                </Field>
                <Button
                  variant="outline"
                  loading={discovery.busy}
                  icon={<RefreshCw className="h-3.5 w-3.5" />}
                  onClick={() => void handleFetchModels()}
                >
                  获取模型
                </Button>
                <Button
                  variant="primary"
                  loading={testAction.busy}
                  icon={<Activity className="h-3.5 w-3.5" />}
                  onClick={() => void handleProbe()}
                >
                  运行诊断
                </Button>
              </div>

              {provider === "opencode_go" && channel && (
                <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={saveVerified}
                    onChange={(e) => setSaveVerified(e.target.checked)}
                    className="accent-[var(--primary)]"
                  />
                  <span>若 Chat / Responses 探测成功，自动将该模型标记为已验证转换（verified_conversions）</span>
                </label>
              )}

              <ErrorBox>{discovery.error || testAction.error}</ErrorBox>
              {probeResult && <ProbeResults result={probeResult} />}
            </div>
          )}
        </div>
      </Drawer>

      {jsonModal && (
        <JsonMappingModal
          routes={draftRoutes}
          onApply={(next) => {
            setDraftRoutes(next);
            setRoutesDirty(true);
            toast.success(`已载入 ${next.length} 条映射，请点击保存生效`);
          }}
          onClose={() => setJsonModal(false)}
        />
      )}

      {pickerModal && (
        <CatalogPickerModal
          models={availableModels}
          existingRoutes={draftRoutes}
          onAdd={(items) => {
            updateRoutes((prev) => {
              const seen = new Set(prev.map((r) => `${r.model}\0${r.upstream_model}`));
              const additions = items.filter((item) => !seen.has(`${item.model}\0${item.upstream_model}`));
              return [...prev, ...additions];
            });
          }}
          onClose={() => setPickerModal(false)}
        />
      )}
    </>
  );
}

function ChannelCatalog({
  channel,
  onClose,
  onRefresh,
}: {
  channel: Channel;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const api = useApi();
  const action = useAction();
  const [search, setSearch] = useState("");
  const [refreshed, setRefreshed] = useState<Channel>();

  const currentChannel = refreshed ?? channel;
  const entries = catalogEntries(currentChannel.catalog);
  const matches = entries.filter((e) => e.id.toLowerCase().includes(search.trim().toLowerCase()));

  async function toggleGoConversion(modelId: string, apiKey: "chat-completions" | "responses", current: boolean) {
    await action.run(async () => {
      const target = entries.find((e) => e.id === modelId);
      const nextConv = { ...(target?.verified_conversions ?? {}), [apiKey]: !current };
      const updated = await api<Channel>(`/channels/${encodeURIComponent(channel.id)}/catalog/verify`, {
        method: "POST",
        body: { model: modelId, verified_conversions: nextConv },
      });
      setRefreshed(updated);
      onRefresh();
      toast.success(`已更新 ${modelId} 的 ${apiKey} 转换权限`);
    });
  }

  return (
    <Drawer
      title={`${channel.name} · 模型目录`}
      subtitle={`共发现 ${entries.length} 个模型`}
      widthClass="max-w-2xl"
      onClose={onClose}
      extra={
        <Button
          variant="outline"
          size="xs"
          loading={action.busy}
          icon={<RefreshCw className="h-3.5 w-3.5" />}
          onClick={() =>
            void action.run(async () => {
              const updated = await api<Channel>(`/channels/${encodeURIComponent(channel.id)}/models/refresh`, {
                method: "POST",
              });
              setRefreshed(updated);
              onRefresh();
              toast.success("模型目录已刷新");
            })
          }
        >
          刷新目录
        </Button>
      }
    >
      <div className="space-y-3">
        <Input
          icon={<Search className="h-3.5 w-3.5" />}
          placeholder="搜索目录模型 ID…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <ErrorBox>{action.error}</ErrorBox>
        {matches.length === 0 ? (
          <Empty title={entries.length ? "没有匹配的模型" : "尚未发现模型，请点击右上角刷新目录"} />
        ) : (
          <div className="rounded-xl border border-[var(--border)] divide-y divide-[var(--border)] overflow-hidden">
            {matches.map((entry) => {
              const isGo = currentChannel.provider === "opencode_go";
              const chatNative = Boolean(entry.api && typeof entry.api["chat-completions"] === "object");
              const respNative = Boolean(entry.api && typeof entry.api["responses"] === "object");
              const chatConv = entry.verified_conversions?.["chat-completions"] === true;
              const respConv = entry.verified_conversions?.["responses"] === true;

              return (
                <div key={entry.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs hover:bg-[var(--surface-hover)]">
                  <div className="min-w-0">
                    <code className="mono font-medium text-[var(--text)] break-all">{entry.id}</code>
                    {entry.type && <span className="ml-2 text-[11px] text-[var(--text-muted)]">{entry.type}</span>}
                  </div>
                  {isGo && (
                    <div className="flex items-center gap-1.5">
                      {chatNative ? (
                        <Badge tone="good">Chat 原生</Badge>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void toggleGoConversion(entry.id, "chat-completions", chatConv)}
                          className={cn(
                            "px-2 py-0.5 rounded border text-[11px] cursor-pointer",
                            chatConv
                              ? "bg-[var(--primary-soft)] border-[var(--primary-border)] text-[var(--primary)]"
                              : "bg-[var(--surface-muted)] border-[var(--border)] text-[var(--text-muted)]",
                          )}
                        >
                          {chatConv ? "✓ Chat 转换" : "+ 启用 Chat 转换"}
                        </button>
                      )}
                      {respNative ? (
                        <Badge tone="good">Responses 原生</Badge>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void toggleGoConversion(entry.id, "responses", respConv)}
                          className={cn(
                            "px-2 py-0.5 rounded border text-[11px] cursor-pointer",
                            respConv
                              ? "bg-[var(--primary-soft)] border-[var(--primary-border)] text-[var(--primary)]"
                              : "bg-[var(--surface-muted)] border-[var(--border)] text-[var(--text-muted)]",
                          )}
                        >
                          {respConv ? "✓ Resp 转换" : "+ 启用 Resp 转换"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Drawer>
  );
}

function ChannelUsage({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const resource = useResource<
    Data & { usage?: Record<string, { status?: string; percent?: number; resetsAt?: number | string }> }
  >(`/channels/${encodeURIComponent(channel.id)}/usage-limit`);

  return (
    <Modal
      title={`${channel.name} · 账号用量限制`}
      onClose={onClose}
      footer={
        <>
          <Refresh loading={resource.loading} onClick={resource.refresh} />
          <Button variant="primary" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <ErrorBox>{resource.error}</ErrorBox>
      {resource.loading && <Loading />}
      {resource.data && (
        <div className="space-y-3">
          {resource.data.usage && (
            <div className="space-y-2.5">
              {Object.entries(resource.data.usage).map(([period, win]) => (
                <div key={period} className="rounded-xl border border-[var(--border)] p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-[var(--text)]">
                      {period === "rolling" ? "滚动窗口" : label(period)}
                    </span>
                    <span className="tabular-nums font-semibold">
                      {typeof win.percent === "number"
                        ? `${formatNumber(win.percent)}%`
                        : win.status === "ok"
                          ? "正常"
                          : (win.status ?? "–")}
                    </span>
                  </div>
                  {typeof win.percent === "number" && (
                    <ProgressBar
                      value={win.percent}
                      tone={win.percent > 85 ? "bad" : win.percent > 60 ? "warn" : "primary"}
                    />
                  )}
                  {win.resetsAt != null && (
                    <div className="text-[11px] text-[var(--text-muted)]">重置时间：{formatDate(win.resetsAt)}</div>
                  )}
                </div>
              ))}
            </div>
          )}
          <Details value={resource.data} title="上游用量接口返回详情" />
        </div>
      )}
    </Modal>
  );
}

type ChannelDialog =
  | { kind: "create"; initialTab?: "connection" | "mapping" | "probe" }
  | { kind: "edit" | "delete" | "catalog" | "usage"; id: string; initialTab?: "connection" | "mapping" | "probe" }
  | { kind: "probe"; id: string }
  | { kind: "probe-all" };

type ChannelUsage = {
  channel_id: string | null;
  requests: number;
  success: number;
  cost_usd: number;
  avg_ttft_ms: number | null;
  p95_ttft_ms: number | null;
};

/** First-token latency, coloured the way operators read it: fast, usable, slow. */
function LatencyCell({ value, p95 }: { value?: number; p95?: number }) {
  if (value == null) return <span className="text-[var(--text-muted)]">–</span>;
  const color = value < 1500 ? "var(--success)" : value < 4000 ? "var(--warning)" : "var(--danger)";
  return (
    <>
      <div className="font-mono" style={{ color }}>
        {value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`}
      </div>
      {p95 != null && (
        <div className="text-[11px] text-[var(--text-muted)]">P95 {p95 < 1000 ? `${Math.round(p95)} ms` : `${(p95 / 1000).toFixed(1)} s`}</div>
      )}
    </>
  );
}

/** One dot per upstream key: green usable, amber throttled, red unreachable or quarantined. */
function KeyDots({ channel, runtime }: { channel: Channel; runtime?: ChannelRuntimeStatus }) {
  const keys = [{ id: channel.id, name: "主密钥" }, ...(channel.upstream_keys ?? []).map((key) => ({ id: key.id, name: key.name || key.id }))];
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1">
      {keys.map((key) => {
        const state = runtime?.upstream_keys?.[key.id];
        const [color, text] = !state
          ? ["var(--series-other)", "暂无运行数据"]
          : state.quarantined
            ? ["var(--danger)", `凭据被拒，隔离 ${formatCooldown(state.quarantine_ms)}`]
            : state.unreachable_ms > 0
              ? ["var(--danger)", `连接失败，冷却 ${formatCooldown(state.unreachable_ms)}`]
              : state.throttle_ms > 0
                ? ["var(--warning)", `上游限流，冷却 ${formatCooldown(state.throttle_ms)}`]
                : state.models.some((m) => m.circuit === "open")
                  ? ["var(--warning)", "部分模型熔断"]
                  : ["var(--success)", "可用"];
        return (
          <span
            key={key.id}
            title={`${key.name}：${text}`}
            className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-1 py-px text-[10px] text-[var(--text-muted)]"
          >
            <i className="size-1.5 rounded-full" style={{ background: color }} />
            <span className="max-w-[72px] truncate">{key.name}</span>
          </span>
        );
      })}
    </div>
  );
}

export function Channels({ create = false }: { create?: boolean }) {
  const api = useApi();
  const router = useRouter();
  const resource = useResource<Channel[]>("/channels");
  const routesResource = useResource<ModelRoute[]>("/models");
  const healthResource = useResource<Health>("/health?probes=1");
  const [dayStart] = useState(() => Math.floor(Date.now() / 1000) - 86400);
  const usage = useResource<{ by_channel?: ChannelUsage[] }>(`/stats?from=${dayStart}`, "channel-usage");
  const resetAction = useAction();

  const [dialog, setDialog] = useState<ChannelDialog | undefined>(() => (create ? { kind: "create" } : undefined));
  const [search, setSearch] = useState("");
  // Drop `?new=1` once consumed so a reload or back navigation does not reopen the form.
  useEffect(() => {
    if (create) router.replace("/channels");
  }, [create, router]);
  const [cascadeDelete, setCascadeDelete] = useState(true);

  const channels = resource.data ?? [];
  const enabledChannels = channels.filter((ch) => ch.enabled);
  const allRoutes = routesResource.data ?? [];
  const runtimeMap = healthResource.data?.routing?.channels ?? {};

  const routesByChannel = useMemo(() => {
    const map = new Map<string, ModelRoute[]>();
    for (const route of routesResource.data ?? []) {
      const routes = map.get(route.channel_id);
      if (routes) routes.push(route);
      else map.set(route.channel_id, [route]);
    }
    return map;
  }, [routesResource.data]);

  const term = search.trim().toLowerCase();
  // Grouped the way the scheduler groups them: highest priority first, heavier weight first.
  const filtered = channels
    .filter((ch) => [ch.name, providerLabels[ch.provider], ch.base_url].some((f) => f.toLowerCase().includes(term)))
    .sort((a, b) => b.priority - a.priority || Number(b.enabled) - Number(a.enabled) || b.weight - a.weight || a.name.localeCompare(b.name));
  const usageByChannel = new Map((usage.data?.by_channel ?? []).flatMap((row) => (row.channel_id ? [[row.channel_id, row]] : [])));
  const tierWeight = new Map<number, number>();
  for (const ch of enabledChannels) tierWeight.set(ch.priority, (tierWeight.get(ch.priority) ?? 0) + ch.weight);
  const topPriority = enabledChannels.length ? Math.max(...enabledChannels.map((ch) => ch.priority)) : undefined;
  const selected = dialog && "id" in dialog ? channels.find((ch) => ch.id === dialog.id) : undefined;
  const selectedRoutes = (selected && routesByChannel.get(selected.id)) || [];
  const close = () => setDialog(undefined);

  function refreshAll() {
    resource.refresh();
    routesResource.refresh();
    healthResource.refresh();
  }

  async function resetHealth(ch: Channel) {
    await resetAction.run(async () => {
      await api(`/channels/${encodeURIComponent(ch.id)}/reset`, { method: "POST" });
      healthResource.refresh();
      toast.success(`已清除「${ch.name}」的隔离与熔断状态`);
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="w-full sm:w-80">
          <Input
            icon={<Search className="h-3.5 w-3.5" />}
            placeholder="搜索渠道名称、提供商或 URL…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!enabledChannels.length}
            icon={<Activity className="h-3.5 w-3.5 text-[var(--primary)]" />}
            aria-haspopup="dialog"
            onClick={() => setDialog({ kind: "probe-all" })}
          >
            检测全部渠道
          </Button>
          <Refresh loading={resource.loading || healthResource.loading} onClick={refreshAll} />
          <Button
            variant="primary"
            size="sm"
            icon={<Plus className="h-3.5 w-3.5" />}
            onClick={() => setDialog({ kind: "create" })}
          >
            添加渠道
          </Button>
        </div>
      </div>

      <ErrorBox>{resource.error || routesResource.error || healthResource.error || resetAction.error}</ErrorBox>

      <Panel
        title="上游渠道列表"
        detail={`共 ${channels.length} 个渠道 · 已启用 ${enabledChannels.length} 个 · 关联 ${allRoutes.length} 条模型路由`}
      >
        {resource.loading && !resource.data ? (
          <Loading />
        ) : filtered.length === 0 ? (
          <Empty
            title={channels.length ? "没有匹配的渠道" : "尚未配置任何上游渠道"}
            description="支持 OpenAI、DeepSeek 与 OpenCode Go。添加渠道后可直接在抽屉内批量导入模型与配置映射。"
            action={
              !channels.length && (
                <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setDialog({ kind: "create" })}>
                  添加第一个渠道
                </Button>
              )
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">渠道</th>
                  <th className="px-4 py-2.5 text-left font-medium">健康状态</th>
                  <th className="px-4 py-2.5 text-right font-medium" title="近 24 小时经该渠道完成的请求">近 24 小时</th>
                  <th className="px-4 py-2.5 text-right font-medium">首包延迟</th>
                  <th className="px-4 py-2.5 text-left font-medium">并发水位</th>
                  <th className="px-4 py-2.5 text-left font-medium">调度参数</th>
                  <th className="px-4 py-2.5 text-left font-medium">路由 / 目录</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {filtered.flatMap((ch, index) => {
                  const rt = runtimeMap[ch.id];
                  const stat = usageByChannel.get(ch.id);
                  const successRate = stat && stat.requests ? stat.success / stat.requests : undefined;
                  const header =
                    !term && (index === 0 || filtered[index - 1].priority !== ch.priority) ? (
                      <tr key={`tier-${ch.priority}`} className="bg-[var(--surface-muted)]/40">
                        <td colSpan={8} className="px-4 py-1.5 text-[11px] text-[var(--text-muted)]">
                          <span className="font-semibold text-[var(--text-secondary)]">优先级 {ch.priority}</span>
                          {" · "}
                          {ch.priority === topPriority
                            ? "首选组：请求先在这一组内按权重分配"
                            : "备用组：更高优先级组全部不可用时才启用"}
                        </td>
                      </tr>
                    ) : null;
                  const inFlight = rt?.in_flight ?? 0;
                  const maxConc = rt?.max_concurrency ?? ch.max_concurrency;
                  const channelRoutes = routesByChannel.get(ch.id) ?? [];
                  const cCount = catalogModels(ch.catalog).length;
                  const isAlert =
                    rt &&
                    (rt.quarantined ||
                      rt.throttle_ms > 0 ||
                      rt.unreachable_ms > 0 ||
                      rt.models.some((m) => m.circuit !== "closed"));

                  return [header, (
                    <tr key={ch.id} className={cn("hover:bg-[var(--surface-hover)]", !ch.enabled && "opacity-60")}>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <strong className="text-sm font-semibold text-[var(--text)]">{ch.name}</strong>
                          <Badge>{providerLabels[ch.provider]}</Badge>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate max-w-[260px]" title={ch.base_url}>
                          {ch.base_url}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <div className="flex items-center gap-1">
                            <span className="text-[var(--text-muted)]">运行时</span>
                            <ChannelHealthBadge enabled={ch.enabled} runtime={rt} />
                          </div>
                          <div className="flex items-center gap-1">
                            <span className="text-[var(--text-muted)]">模型测活</span>
                            <ChannelProbeSummary channel={ch} routes={channelRoutes} health={healthResource.data} />
                          </div>
                        </div>
                        {(ch.upstream_keys?.length ?? 0) > 0 && <KeyDots channel={ch} runtime={rt} />}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {stat && stat.requests > 0 ? (
                          <>
                            <div className="font-mono text-[var(--text)]">{formatCompact(stat.requests)} 次</div>
                            <div
                              className="text-[11px]"
                              style={{ color: successRate! >= 0.98 ? "var(--success)" : successRate! >= 0.9 ? "var(--warning)" : "var(--danger)" }}
                            >
                              成功 {percentFormat.format(successRate!)}
                              {stat.cost_usd > 0 && <span className="text-[var(--text-muted)]"> · {formatCost(stat.cost_usd)}</span>}
                            </div>
                          </>
                        ) : (
                          <span className="text-[var(--text-muted)]">无请求</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        <LatencyCell value={stat?.avg_ttft_ms ?? undefined} p95={stat?.p95_ttft_ms ?? undefined} />
                      </td>
                      <td className="px-4 py-3 min-w-[130px]">
                        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] tabular-nums mb-1">
                          <span>{inFlight} / {maxConc}</span>
                        </div>
                        <ProgressBar
                          value={inFlight}
                          max={maxConc}
                          tone={inFlight >= maxConc ? "bad" : inFlight > maxConc * 0.75 ? "warn" : "primary"}
                        />
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)] tabular-nums whitespace-nowrap">
                        <div>优先级 {ch.priority} · 权重 {ch.weight}</div>
                        <div className="text-[11px] text-[var(--text-muted)]" title="按渠道默认权重计算；模型路由上单独设置的权重以「调度与路由」页为准">
                          {ch.enabled && tierWeight.get(ch.priority)
                            ? `同组占 ${percentFormat.format(ch.weight / tierWeight.get(ch.priority)!)}`
                            : "不参与分配"}
                          {" · "}超时 {ch.timeout_ms / 1000}s
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => setDialog({ kind: "edit", id: ch.id, initialTab: "mapping" })}
                          >
                            {channelRoutes.length} 条映射
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            icon={<BookOpen className="h-3 w-3" />}
                            onClick={() => setDialog({ kind: "catalog", id: ch.id })}
                          >
                            {cCount}
                          </Button>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          {isAlert && (
                            <Button
                              variant="ghost"
                              size="xs"
                              title="重置渠道健康状态"
                              loading={resetAction.busy}
                              onClick={() => void resetHealth(ch)}
                              icon={<RotateCcw className="h-3.5 w-3.5 text-[var(--warning)]" />}
                            >
                              恢复
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="xs"
                            icon={<Activity className="h-3.5 w-3.5" />}
                            aria-label={`测活 ${ch.name}`}
                            aria-haspopup="dialog"
                            onClick={() => setDialog({ kind: "probe", id: ch.id })}
                          >
                            测活
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => setDialog({ kind: "edit", id: ch.id, initialTab: "connection" })}
                          >
                            编辑
                          </Button>
                          <DropdownMenu
                            trigger={
                              <Button
                                variant="ghost"
                                size="xs"
                                aria-label={`${ch.name} 更多操作`}
                                icon={<Ellipsis className="h-4 w-4" />}
                              />
                            }
                            items={[
                              {
                                key: "probe",
                                label: "诊断",
                                icon: <Activity className="h-3.5 w-3.5" />,
                                onClick: () => setDialog({ kind: "edit", id: ch.id, initialTab: "probe" }),
                              },
                              {
                                key: "mapping",
                                label: "管理模型映射",
                                icon: <Layers className="h-3.5 w-3.5" />,
                                onClick: () => setDialog({ kind: "edit", id: ch.id, initialTab: "mapping" }),
                              },
                              ...(ch.provider === "opencode_go"
                                ? [
                                    {
                                      key: "usage",
                                      label: "账号用量限制",
                                      icon: <CircleGauge className="h-3.5 w-3.5" />,
                                      onClick: () => setDialog({ kind: "usage", id: ch.id }),
                                    },
                                  ]
                                : []),
                              {
                                key: "delete",
                                label: "删除渠道",
                                icon: <Trash2 className="h-3.5 w-3.5" />,
                                danger: true,
                                onClick: () => {
                                  setCascadeDelete(true);
                                  setDialog({ kind: "delete", id: ch.id });
                                },
                              },
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  )];
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {(dialog?.kind === "create" || (dialog?.kind === "edit" && selected)) && (
        <ChannelEditor
          key={dialog.kind === "edit" ? `${selected!.id}:${dialog.initialTab}` : "create"}
          channel={selected}
          routes={selectedRoutes}
          initialTab={dialog.initialTab ?? "connection"}
          onClose={close}
          onSaved={() => {
            close();
            refreshAll();
          }}
        />
      )}

      {dialog?.kind === "probe" && selected && (
        <ProbeDrawer
          title={`${selected.name} · 模型测活`}
          channels={[selected]}
          routes={selectedRoutes}
          health={healthResource.data}
          onRefresh={healthResource.refresh}
          onClose={close}
        />
      )}

      {dialog?.kind === "probe-all" && (
        <ProbeDrawer
          title="检测全部渠道"
          channels={enabledChannels}
          routes={enabledChannels.flatMap((ch) => routesByChannel.get(ch.id) ?? [])}
          health={healthResource.data}
          onRefresh={healthResource.refresh}
          onClose={close}
        />
      )}

      {dialog?.kind === "delete" && selected && (
        <DeleteDialog
          item={selected.name}
          onClose={close}
          extra={
            selectedRoutes.length > 0 ? (
              <label className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-muted)]/40 px-3 py-2 text-xs text-[var(--text)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={cascadeDelete}
                  onChange={(e) => setCascadeDelete(e.target.checked)}
                  className="accent-[var(--primary)]"
                />
                <span>同时删除该渠道关联的 {selectedRoutes.length} 条模型路由</span>
              </label>
            ) : undefined
          }
          remove={async () => {
            await api(
              `/channels/${encodeURIComponent(selected.id)}${cascadeDelete ? "?cascade=true" : ""}`,
              { method: "DELETE" },
            );
            close();
            refreshAll();
            toast.success(`渠道「${selected.name}」已删除`);
          }}
        />
      )}

      {dialog?.kind === "catalog" && selected && (
        <ChannelCatalog channel={selected} onClose={close} onRefresh={refreshAll} />
      )}

      {dialog?.kind === "usage" && selected && <ChannelUsage channel={selected} onClose={close} />}
    </div>
  );
}
