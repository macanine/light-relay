"use client";

import { Plus, Save, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useApi, useResource } from "../lib/api";
import type { ModelPrice, Settings as SettingsValues } from "../lib/types";
import { Button, Card, Empty, ErrorBox, Field, Input, Loading, Panel, Refresh, Switch, useAction } from "./ui";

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
  });
  const [priceRows, setPriceRows] = useState<PriceRow[]>([]);

  useEffect(() => {
    if (!resource.data) return;
    const { model_prices, ...rest } = resource.data;
    setForm({
      ...rest,
      failover_on_5xx: rest.failover_on_5xx ?? false,
      quarantine_cooldown_secs: rest.quarantine_cooldown_secs ?? 300,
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
          </div>

          <Panel
            title="模型计费单价表 (USD / 1M Tokens)"
            detail="用于数据看板与时序图表估算费用，支持末尾 * 通配符前缀匹配"
            action={
              <div className="flex items-center gap-2">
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
    </div>
  );
}
