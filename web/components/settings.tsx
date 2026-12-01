"use client";

import { BellRing, Download, Globe, Plus, Save, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { adminPath, useApi, useResource } from "../lib/api";
import { formatDate, query } from "../lib/types";
import type { AuditEntry, ModelPrice, PriceSuggestion, Settings as SettingsValues } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorBox,
  Field,
  Input,
  Loading,
  Modal,
  NativeSelect,
  Pagination,
  Panel,
  Refresh,
  Switch,
  useAction,
} from "./ui";

const webhookFormats = [
  { value: "generic", label: "通用 JSON" },
  { value: "feishu", label: "飞书" },
  { value: "dingtalk", label: "钉钉" },
  { value: "wecom", label: "企业微信" },
  { value: "slack", label: "Slack / Telegram" },
];

const auditPageSize = 20;

/** Human-readable names for audited admin calls (method + path). */
function describeAudit(entry: AuditEntry): string {
  const path = entry.target.replace(/\/[0-9a-f-]{36}/g, "/:id");
  const names: Record<string, string> = {
    "POST /login": "登录",
    "POST /logout": "退出登录",
    "PUT /password": "修改密码",
    "POST /channels": "创建渠道",
    "PUT /channels/:id": "修改渠道",
    "DELETE /channels/:id": "删除渠道",
    "PUT /channels/:id/routes": "同步渠道模型映射",
    "POST /channels/:id/reset": "重置渠道健康状态",
    "POST /channels/:id/catalog/verify": "校验模型协议转换",
    "POST /channels/:id/models/refresh": "刷新上游模型目录",
    "POST /models": "创建模型路由",
    "PUT /models/:id": "修改模型路由",
    "DELETE /models/:id": "删除模型路由",
    "PUT /settings": "修改网关设置",
    "POST /keys": "签发 API 密钥",
    "PUT /keys/:id": "修改 API 密钥",
    "DELETE /keys/:id": "删除 API 密钥",
    "POST /resource-bindings": "登记资源绑定",
  };
  return names[`${entry.method} ${path}`] ?? `${entry.method} ${entry.target}`;
}

function OpenRouterSync({ existing, onApply, onClose }: {
  existing: Set<string>;
  onApply: (prices: Record<string, ModelPrice>) => void;
  onClose: () => void;
}) {
  const result = useResource<{ catalog_size: number; suggestions: PriceSuggestion[] }>("/pricing/openrouter");
  const matched = (result.data?.suggestions ?? []).filter((item) => item.matched && item.price);
  const unmatched = (result.data?.suggestions ?? []).filter((item) => !item.matched);
  const [selected, setSelected] = useState<Set<string>>();
  // Preselect models that have no price yet; existing entries are only overwritten when ticked.
  const chosen = selected ?? new Set(matched.filter((item) => !existing.has(item.model)).map((item) => item.model));
  function toggle(model: string) {
    const next = new Set(chosen);
    if (next.has(model)) next.delete(model);
    else next.add(model);
    setSelected(next);
  }
  return (
    <Modal
      title="从 OpenRouter 同步价格"
      detail="按公开模型名与上游模型 ID 匹配 OpenRouter 公开价格。勾选的条目会写入单价表，保存设置后生效。"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            disabled={!chosen.size}
            onClick={() => {
              onApply(Object.fromEntries(matched.filter((item) => chosen.has(item.model)).map((item) => [item.model, item.price!])));
              onClose();
            }}
          >
            填入 {chosen.size} 个价格
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <ErrorBox>{result.error}</ErrorBox>
        {result.loading && !result.data && <Loading title="正在获取 OpenRouter 价格目录…" />}
        {result.data && (
          <>
            <p className="text-xs text-[var(--text-muted)]">
              目录共 {result.data.catalog_size} 个模型，匹配到 {matched.length} 个，未匹配 {unmatched.length} 个。
            </p>
            {matched.length > 0 && (
              <div className="max-h-80 overflow-y-auto rounded-lg border border-[var(--border)]">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-[var(--surface-muted)] text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium" />
                      <th className="px-3 py-2 text-left font-medium">公开模型 → OpenRouter</th>
                      <th className="px-3 py-2 text-right font-medium">输入 / 输出 / 缓存读（$/1M）</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {matched.map((item) => (
                      <tr key={item.model}>
                        <td className="px-3 py-2">
                          <input type="checkbox" aria-label={`同步 ${item.model}`} checked={chosen.has(item.model)} onChange={() => toggle(item.model)} />
                        </td>
                        <td className="px-3 py-2">
                          <div className="font-medium mono">{item.model}</div>
                          <div className="text-[11px] text-[var(--text-muted)] mono">
                            {item.matched}
                            {existing.has(item.model) && <Badge tone="warn" className="ml-1.5">将覆盖现有价格</Badge>}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          {item.price!.input_per_1m} / {item.price!.output_per_1m} / {item.price!.cached_per_1m}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {unmatched.length > 0 && (
              <p className="text-[11px] text-[var(--text-muted)]">
                未匹配：{unmatched.map((item) => item.model).join("、")}。可以手动添加价格。
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

function AuditPanel() {
  const [offset, setOffset] = useState(0);
  const audit = useResource<AuditEntry[]>(query("/audit", { limit: auditPageSize, offset }));
  const rows = audit.data ?? [];
  return (
    <Panel
      title="操作审计"
      detail="记录所有修改配置的管理操作（不含请求内容与密钥）"
      action={
        <div className="flex items-center gap-2">
          <a
            href={`${adminPath}/config/export`}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-hover)]"
          >
            <Download className="h-3 w-3" /> 导出配置备份
          </a>
          <Refresh loading={audit.loading} onClick={audit.refresh} />
        </div>
      }
    >
      <ErrorBox className="m-4">{audit.error}</ErrorBox>
      {audit.loading && !audit.data ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty title="暂无操作记录" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
              <tr>
                <th className="px-4 py-2 text-left font-medium">时间</th>
                <th className="px-4 py-2 text-left font-medium">操作</th>
                <th className="px-4 py-2 text-left font-medium">结果</th>
                <th className="px-4 py-2 text-left font-medium">来源 IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {rows.map((entry) => (
                <tr key={entry.id}>
                  <td className="px-4 py-2 whitespace-nowrap text-[var(--text-muted)]">{formatDate(entry.at)}</td>
                  <td className="px-4 py-2">
                    <div className="font-medium text-[var(--text)]">{describeAudit(entry)}</div>
                    <div className="mono text-[11px] text-[var(--text-muted)]">{entry.action}</div>
                  </td>
                  <td className="px-4 py-2">
                    <Badge tone={entry.status < 400 ? "good" : "bad"}>HTTP {entry.status}</Badge>
                  </td>
                  <td className="px-4 py-2 mono text-[var(--text-secondary)]">{entry.ip ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {audit.data && (offset > 0 || rows.length >= auditPageSize) && (
        <Pagination offset={offset} count={rows.length} limit={auditPageSize} loading={audit.loading} onChange={setOffset} />
      )}
    </Panel>
  );
}

const presetPrices: Record<string, ModelPrice> = {
  "gpt-4o": { input_per_1m: 2.5, output_per_1m: 10, cached_per_1m: 1.25, cache_write_per_1m: 0 },
  "gpt-4o-mini": { input_per_1m: 0.15, output_per_1m: 0.6, cached_per_1m: 0.075, cache_write_per_1m: 0 },
  "gpt-5*": { input_per_1m: 1.25, output_per_1m: 10, cached_per_1m: 0.125, cache_write_per_1m: 0 },
  "deepseek-chat": { input_per_1m: 0.27, output_per_1m: 1.1, cached_per_1m: 0.07, cache_write_per_1m: 0 },
  "deepseek-reasoner": { input_per_1m: 0.55, output_per_1m: 2.19, cached_per_1m: 0.14, cache_write_per_1m: 0 },
};

type PriceRow = { model: string } & ModelPrice;

export function Settings() {
  const api = useApi();
  const resource = useResource<SettingsValues>("/settings");
  const action = useAction();

  const [form, setForm] = useState<Omit<SettingsValues, "model_prices">>({
    affinity: true,
    prefix: true,
    session_ttl_secs: 0,
    prefix_ttl_secs: 0,
    max_attempts: 2,
    failover: true,
    failover_on_5xx: false,
    breaker_failures: 3,
    breaker_cooldown_secs: 30,
    quarantine_cooldown_secs: 300,
    probe_interval_secs: 300,
    alert_webhook_url: "",
    alert_webhook_format: "generic",
  });
  const [priceRows, setPriceRows] = useState<PriceRow[]>([]);
  const [syncing, setSyncing] = useState(false);
  const testAction = useAction();

  useEffect(() => {
    if (!resource.data) return;
    const { model_prices, ...rest } = resource.data;
    setForm({
      ...rest,
      failover_on_5xx: rest.failover_on_5xx ?? false,
      quarantine_cooldown_secs: rest.quarantine_cooldown_secs ?? 300,
      alert_webhook_url: rest.alert_webhook_url ?? "",
      alert_webhook_format: rest.alert_webhook_format ?? "generic",
    });
    setPriceRows(
      Object.entries(model_prices ?? {}).map(([model, price]) => ({
        model,
        ...price,
      })),
    );
  }, [resource.data]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const model_prices: Record<string, ModelPrice> = {};
    for (const row of priceRows) {
      const m = row.model.trim();
      if (!m) {
        action.setError("单价表中的模型名称不能为空");
        return;
      }
      model_prices[m] = {
        input_per_1m: Math.max(0, Number(row.input_per_1m) || 0),
        output_per_1m: Math.max(0, Number(row.output_per_1m) || 0),
        cached_per_1m: Math.max(0, Number(row.cached_per_1m) || 0),
        cache_write_per_1m: Math.max(0, Number(row.cache_write_per_1m) || 0),
      };
    }
    await action.run(async () => {
      await api<SettingsValues>("/settings", {
        method: "PUT",
        body: { ...form, model_prices },
      });
      resource.refresh();
      toast.success("网关设置已保存");
    });
  }

  function importPresets() {
    setPriceRows((prev) => {
      const existing = new Set(prev.map((r) => r.model));
      const additions: PriceRow[] = Object.entries(presetPrices)
        .filter(([m]) => !existing.has(m))
        .map(([model, p]) => ({ model, ...p }));
      return [...prev, ...additions];
    });
    toast.success("已填入常见模型参考单价（美元 / 1M Tokens）");
  }

  return (
    <div className="space-y-4">
      <ErrorBox>{resource.error || action.error}</ErrorBox>
      {!resource.data && resource.loading ? (
        <Loading />
      ) : (
        <form onSubmit={(e) => void save(e)} className="space-y-4">
          <div className="flex items-center justify-end gap-2">
            <Refresh loading={resource.loading} onClick={resource.refresh} />
            <Button type="submit" variant="primary" loading={action.busy} icon={<Save className="h-3.5 w-3.5" />}>
              保存设置
            </Button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card className="p-5 space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text)]">路由亲和性</h2>
                <p className="text-xs text-[var(--text-muted)]">提升 Agent 多轮对话的上游 Prompt Cache 命中率</p>
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium text-[var(--text)]">会话亲和性 (Session Affinity)</div>
                  <div className="text-[11px] text-[var(--text-muted)]">优先将同一会话路由到之前绑定的上游渠道</div>
                </div>
                <Switch
                  checked={form.affinity}
                  onChange={(v) => setForm((p) => ({ ...p, affinity: v }))}
                  aria-label="会话亲和性"
                />
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium text-[var(--text)]">前缀亲和性 (Prefix Hash)</div>
                  <div className="text-[11px] text-[var(--text-muted)]">优先路由到曾处理过相同上下文前缀的渠道</div>
                </div>
                <Switch
                  checked={form.prefix}
                  onChange={(v) => setForm((p) => ({ ...p, prefix: v }))}
                  aria-label="前缀亲和性"
                />
              </div>
              <div className="grid grid-cols-2 gap-3 pt-2 border-t border-[var(--border)]">
                <Field label="会话有效期 (秒)" hint="设为 0 则按提供商自动适配">
                  <Input
                    type="number"
                    min={0}
                    value={form.session_ttl_secs}
                    onChange={(e) => setForm((p) => ({ ...p, session_ttl_secs: Math.max(0, Number(e.target.value) || 0) }))}
                  />
                </Field>
                <Field label="前缀有效期 (秒)" hint="设为 0 则按提供商自动适配">
                  <Input
                    type="number"
                    min={0}
                    value={form.prefix_ttl_secs}
                    onChange={(e) => setForm((p) => ({ ...p, prefix_ttl_secs: Math.max(0, Number(e.target.value) || 0) }))}
                  />
                </Field>
              </div>
            </Card>

            <Card className="p-5 space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text)]">故障转移策略</h2>
                <p className="text-xs text-[var(--text-muted)]">控制上游失败时的重试与跨渠道降级行为</p>
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium text-[var(--text)]">启用故障转移 (Failover)</div>
                  <div className="text-[11px] text-[var(--text-muted)]">遇到连接失败、429 限流或凭据失效时切换至下一渠道</div>
                </div>
                <Switch
                  checked={form.failover}
                  onChange={(v) => setForm((p) => ({ ...p, failover: v }))}
                  aria-label="故障转移"
                />
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium text-[var(--text)]">5xx / 超时自动切换渠道</div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    开启后，上游返回 500/502/503/504/408 或请求超时时也自动切换下一渠道重试
                  </div>
                </div>
                <Switch
                  checked={form.failover_on_5xx}
                  onChange={(v) => setForm((p) => ({ ...p, failover_on_5xx: v }))}
                  aria-label="5xx 自动故障转移"
                />
              </div>
              <div className="pt-2 border-t border-[var(--border)]">
                <Field label="单请求最大尝试次数 (1–8)">
                  <Input
                    type="number"
                    min={1}
                    max={8}
                    value={form.max_attempts}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, max_attempts: Math.min(8, Math.max(1, Number(e.target.value) || 1)) }))
                    }
                  />
                </Field>
              </div>
            </Card>

            <Card className="p-5 space-y-4 lg:col-span-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text)]">熔断与自动恢复</h2>
                <p className="text-xs text-[var(--text-muted)]">控制模型级熔断阈值、账号凭据隔离冷却及后台探活周期</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <Field label="触发熔断失败次数">
                  <Input
                    type="number"
                    min={1}
                    value={form.breaker_failures}
                    onChange={(e) => setForm((p) => ({ ...p, breaker_failures: Math.max(1, Number(e.target.value) || 1) }))}
                  />
                </Field>
                <Field label="熔断冷却时间 (秒)">
                  <Input
                    type="number"
                    min={1}
                    value={form.breaker_cooldown_secs}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, breaker_cooldown_secs: Math.max(1, Number(e.target.value) || 30) }))
                    }
                  />
                </Field>
                <Field label="凭据隔离冷却 (秒)" hint="401/配额不足隔离后自动试探恢复的等待秒数，0 表示仅手动恢复">
                  <Input
                    type="number"
                    min={0}
                    value={form.quarantine_cooldown_secs}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, quarantine_cooldown_secs: Math.max(0, Number(e.target.value) || 0) }))
                    }
                  />
                </Field>
                <Field label="后台健康探测间隔 (秒)">
                  <Input
                    type="number"
                    min={1}
                    value={form.probe_interval_secs}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, probe_interval_secs: Math.max(1, Number(e.target.value) || 300) }))
                    }
                  />
                </Field>
              </div>
            </Card>
            <Card className="p-5 space-y-4 lg:col-span-2">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text)]">
                    <BellRing className="h-4 w-4 text-[var(--primary)]" /> 告警通知
                  </h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    渠道被隔离、无法连接、模型熔断或恢复时，以及密钥月度用量达到预算 80% / 100% 时推送到 Webhook。留空即关闭。
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_180px_auto] sm:items-end">
                <Field label="Webhook 地址" hint="Telegram 可填 https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<ID> 并选择 Slack / Telegram 格式">
                  <Input
                    type="url"
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
                    value={form.alert_webhook_url}
                    onChange={(e) => setForm((p) => ({ ...p, alert_webhook_url: e.target.value }))}
                  />
                </Field>
                <Field label="消息格式">
                  <NativeSelect
                    value={form.alert_webhook_format}
                    options={webhookFormats}
                    onChange={(value) => setForm((p) => ({ ...p, alert_webhook_format: value as SettingsValues["alert_webhook_format"] }))}
                  />
                </Field>
                <Button
                  variant="outline"
                  loading={testAction.busy}
                  disabled={!form.alert_webhook_url.trim()}
                  onClick={() =>
                    void testAction.run(async () => {
                      const result = await api<{ ok: boolean; error?: string }>("/settings/alert-test", {
                        method: "POST",
                        body: { url: form.alert_webhook_url, format: form.alert_webhook_format },
                      });
                      if (!result.ok) throw new Error(`测试消息发送失败：${result.error ?? "未知错误"}`);
                      toast.success("测试消息已发送");
                    })
                  }
                >
                  发送测试
                </Button>
              </div>
              <ErrorBox>{testAction.error}</ErrorBox>
            </Card>
          </div>

          <Panel
            title="模型计费单价表 (USD / 1M Tokens)"
            detail="用于数据看板与时序图表估算费用，支持末尾 * 通配符前缀匹配"
            action={
              <div className="flex items-center gap-2">
                <Button variant="outline" size="xs" icon={<Globe className="h-3 w-3" />} onClick={() => setSyncing(true)}>
                  从 OpenRouter 同步
                </Button>
                <Button variant="outline" size="xs" icon={<Sparkles className="h-3 w-3" />} onClick={importPresets}>
                  填入预设单价
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  icon={<Plus className="h-3 w-3" />}
                  onClick={() =>
                    setPriceRows((prev) => [
                      ...prev,
                      { model: "", input_per_1m: 0, output_per_1m: 0, cached_per_1m: 0, cache_write_per_1m: 0 },
                    ])
                  }
                >
                  添加模型价格
                </Button>
              </div>
            }
          >
            {priceRows.length === 0 ? (
              <Empty title="尚未配置模型单价" description="点击「填入预设单价」或手动添加公开模型每百万 Token 价格，看板即可自动估算费用。" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">公开模型 / 前缀*</th>
                      <th className="px-3 py-2 text-left font-medium">输入 ($/1M)</th>
                      <th className="px-3 py-2 text-left font-medium">输出 ($/1M)</th>
                      <th className="px-3 py-2 text-left font-medium">缓存读 ($/1M)</th>
                      <th className="px-3 py-2 text-left font-medium">缓存写 ($/1M)</th>
                      <th className="px-3 py-2 text-right font-medium">删除</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {priceRows.map((row, idx) => (
                      <tr key={idx}>
                        <td className="px-3 py-2">
                          <Input
                            placeholder="如 gpt-4o 或 deepseek-*"
                            value={row.model}
                            onChange={(e) =>
                              setPriceRows((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, model: e.target.value } : r)),
                              )
                            }
                            className="h-8 text-xs mono"
                          />
                        </td>
                        {(["input_per_1m", "output_per_1m", "cached_per_1m", "cache_write_per_1m"] as const).map(
                          (field) => (
                            <td key={field} className="px-3 py-2">
                              <Input
                                type="number"
                                step="any"
                                min={0}
                                value={row[field]}
                                onChange={(e) =>
                                  setPriceRows((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, [field]: Number(e.target.value) || 0 } : r,
                                    ),
                                  )
                                }
                                className="h-8 text-xs tabular-nums"
                              />
                            </td>
                          ),
                        )}
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            aria-label="删除价格条目"
                            onClick={() => setPriceRows((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1.5 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </form>
      )}
      <AuditPanel />
      {syncing && (
        <OpenRouterSync
          existing={new Set(priceRows.map((row) => row.model.trim()))}
          onClose={() => setSyncing(false)}
          onApply={(prices) => {
            setPriceRows((prev) => {
              const kept = prev.filter((row) => !(row.model.trim() in prices));
              return [...kept, ...Object.entries(prices).map(([model, price]) => ({ model, ...price }))];
            });
            toast.success(`已填入 ${Object.keys(prices).length} 个价格，点击「保存设置」生效`);
          }}
        />
      )}
    </div>
  );
}
