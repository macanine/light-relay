"use client";

import {
  AlertTriangle,
  ArrowDown,
  CircleSlash,
  Filter,
  GitBranch,
  Layers,
  Magnet,
  RotateCcw,
  Scale,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { useApi, useResource } from "../lib/api";
import { apiLabels, formatCooldown, percentFormat, providerLabels, query } from "../lib/types";
import type { PlanCandidate, PlanKey, PlanKeyStatus, RoutingPlan, RoutingPlans } from "../lib/types";
import { seriesColors } from "./dashboard-widgets";
import { ModelName } from "./model-mark";
import { Badge, Button, Card, Empty, ErrorBox, Input, Loading, Panel, PanelLink, Switch, cn, useAction } from "./ui";

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------

export const candidateReasons: Record<string, string> = {
  route_disabled: "路由已停用",
  channel_disabled: "渠道已停用",
  channel_missing: "路由指向的渠道不存在",
  weight_zero: "权重为 0，不分配流量",
  concurrency_zero: "并发上限为 0",
  endpoint_unavailable: "上游地址不可用（检查 Base URL 或该协议是否受支持）",
  no_available_key: "所有上游密钥都不可用",
  concurrency_full: "并发已满，新请求暂时绕开",
  lower_priority: "备用：更高优先级组可用时不使用",
  failover_disabled: "未开启故障转移：高优先级组不可用时也不会降级到这里",
};

const keyStatus: Record<PlanKeyStatus, { label: string; color: string; usable: boolean }> = {
  ready: { label: "可用", color: "var(--success)", usable: true },
  half_open: { label: "半开：下一次请求作为探测", color: "var(--warning)", usable: true },
  probing: { label: "正在探测，暂不接新请求", color: "var(--warning)", usable: false },
  breaker_open: { label: "熔断中", color: "var(--danger)", usable: false },
  throttled: { label: "上游限流冷却", color: "var(--warning)", usable: false },
  unreachable: { label: "连接失败冷却", color: "var(--danger)", usable: false },
  quarantined: { label: "凭据被拒，已隔离", color: "var(--danger)", usable: false },
  pending: { label: "等待初始化", color: "var(--series-other)", usable: false },
};

export const selectionReasons: Record<string, string> = {
  hard_binding: "资源硬绑定：请求引用了该账号创建的资源",
  session_affinity: "会话亲和：回到该会话上次使用的账号",
  prefix_affinity: "前缀亲和：该账号已有相同前缀的缓存",
  only_candidate: "同组只有这一个可用候选",
  weighted_round_robin: "按有效权重平滑轮询选中",
};

function cooldown(ms: number) {
  // A zero quarantine cooldown means "until an operator resets it"; the backend reports that as
  // a deadline decades away.
  if (ms > 30 * 86400_000) return "需手动重置";
  return formatCooldown(ms);
}

type PlanHealth = "ok" | "degraded" | "down";

function planHealth(plan: RoutingPlan): PlanHealth {
  if (plan.active_priority === null) return "down";
  const top = plan.tiers.find((tier) => tier.priority === plan.highest_priority);
  const degraded =
    plan.active_priority !== plan.highest_priority ||
    (top?.candidates.some((c) => c.status === "excluded" && c.reason !== "route_disabled" && c.reason !== "channel_disabled") ?? false) ||
    plan.tiers.some((tier) => tier.active && tier.candidates.some((c) => c.status === "ready" && c.keys.some((k) => k.status !== "ready")));
  return degraded ? "degraded" : "ok";
}

const healthTone: Record<PlanHealth, { color: string; label: string }> = {
  ok: { color: "var(--success)", label: "正常" },
  degraded: { color: "var(--warning)", label: "降级" },
  down: { color: "var(--danger)", label: "不可用" },
};

const planKey = (plan: RoutingPlan) => `${plan.model}\u0000${plan.api}`;

// ---------------------------------------------------------------------------------------------
// Rules strip
// ---------------------------------------------------------------------------------------------

function Rule({ step, icon, title, children, tone }: { step: number; icon: ReactNode; title: string; children: ReactNode; tone?: "warn" }) {
  return (
    <li className="relative flex min-w-0 flex-1 gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-lg",
          tone === "warn" ? "bg-[var(--warning-soft)] text-[var(--warning)]" : "bg-[var(--primary-soft)] text-[var(--primary)]",
        )}
      >
        {icon}
      </span>
      <div className="min-w-0">
        <div className="text-xs font-semibold text-[var(--text)]">
          <span className="mr-1 font-mono text-[var(--text-muted)]">{step}</span>
          {title}
        </div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">{children}</div>
      </div>
    </li>
  );
}

function RulesStrip({ settings }: { settings: RoutingPlans["settings"] }) {
  return (
    <Panel
      title="调度规则"
      detail="每个请求都按下面的顺序挑选上游；设置项的当前值直接取自网关配置"
      action={<PanelLink href="/settings">调整设置</PanelLink>}
    >
      <ol className="grid gap-2 p-4 sm:grid-cols-2 xl:grid-cols-5">
        <Rule step={1} icon={<Filter className="size-4" />} title="匹配路由">
          按公开模型名精确匹配；没有时用最长的通配符路由（如 <code className="font-mono">gpt-*</code>）。
        </Rule>
        <Rule step={2} icon={<CircleSlash className="size-4" />} title="排除不可用">
          跳过停用、并发已满、密钥隔离或限流、模型熔断的候选。连续失败 {settings.breaker_failures} 次熔断，冷却{" "}
          {settings.breaker_cooldown_secs}s。
        </Rule>
        <Rule step={3} icon={<Magnet className="size-4" />} title="亲和优先" tone={settings.affinity ? undefined : "warn"}>
          {settings.affinity ? "同一会话回到上次的账号" : "会话亲和已关闭"}
          {settings.prefix ? "；有相同前缀缓存的账号优先" : "；前缀亲和已关闭"}。
        </Rule>
        <Rule step={4} icon={<Layers className="size-4" />} title="优先级分组" tone={settings.failover ? undefined : "warn"}>
          只用最高优先级组。
          {settings.failover ? "整组不可用时降级到下一组。" : "未开启故障转移，整组不可用时直接失败。"}
        </Rule>
        <Rule step={5} icon={<Scale className="size-4" />} title="加权轮询">
          组内按 <b>有效权重 = 配置权重 × 健康系数 × 负载系数</b> 平滑轮询。
          {settings.failover ? `失败最多换 ${settings.max_attempts} 次上游。` : ""}
        </Rule>
      </ol>
    </Panel>
  );
}

// ---------------------------------------------------------------------------------------------
// Model list
// ---------------------------------------------------------------------------------------------

function ModelList({
  plans,
  selected,
  onSelect,
}: {
  plans: RoutingPlan[];
  selected?: string;
  onSelect: (key: string) => void;
}) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const visible = plans.filter((plan) => plan.model.toLowerCase().includes(term));
  return (
    <Card className="flex max-h-[calc(100vh-220px)] min-h-[320px] flex-col overflow-hidden">
      <div className="border-b border-[var(--border)] p-3">
        <Input
          icon={<Search className="h-3.5 w-3.5" />}
          placeholder="搜索模型"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <ul className="flex-1 divide-y divide-[var(--border)] overflow-y-auto">
        {visible.map((plan) => {
          const key = planKey(plan);
          const health = planHealth(plan);
          const all = plan.tiers.flatMap((tier) => tier.candidates);
          const ready = all.filter((c) => c.status === "ready").length;
          const active = key === selected;
          return (
            <li key={key}>
              <button
                type="button"
                onClick={() => onSelect(key)}
                className={cn(
                  "flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors cursor-pointer",
                  active ? "bg-[var(--primary-soft)]" : "hover:bg-[var(--surface-hover)]",
                )}
              >
                <span className="size-2 shrink-0 rounded-full" style={{ background: healthTone[health].color }} title={healthTone[health].label} />
                <span className="min-w-0 flex-1">
                  <ModelName model={plan.model} className={cn("text-xs font-medium", active ? "text-[var(--primary)]" : "text-[var(--text)]")} />
                  <span className="mt-0.5 block text-[10px] text-[var(--text-muted)]">
                    {apiLabels[plan.api]} · {ready}/{all.length} 个渠道接流量
                  </span>
                </span>
              </button>
            </li>
          );
        })}
        {visible.length === 0 && <li className="p-4 text-center text-xs text-[var(--text-muted)]">没有匹配的模型</li>}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Plan detail
// ---------------------------------------------------------------------------------------------

function Verdict({ plan }: { plan: RoutingPlan }) {
  const health = planHealth(plan);
  const active = plan.tiers.find((tier) => tier.active);
  const serving = active?.candidates.filter((c) => c.status === "ready") ?? [];
  let text: string;
  if (!active) {
    text = plan.failover_blocked
      ? "最高优先级组没有可用渠道，且未开启故障转移，新请求会直接返回 503。"
      : "没有任何可用渠道，新请求会返回 503。";
  } else if (plan.active_priority !== plan.highest_priority) {
    text = `优先级 ${plan.highest_priority} 组全部不可用，已降级到优先级 ${plan.active_priority} 组的 ${serving.length} 个渠道。`;
  } else if (serving.length === 1 && serving[0].keys.every((k) => k.status !== "ready")) {
    const only = serving[0].channel_name ?? serving[0].channel_id;
    text = `「${only}」正在等待探测恢复：下一个请求会作为探测发往它，${plan.tiers.length > 1 ? "失败则切到备用组" : "失败则返回错误"}。`;
  } else if (serving.length === 1) {
    text = `所有请求都发往「${serving[0].channel_name ?? serving[0].channel_id}」。`;
  } else {
    text = `优先级 ${plan.active_priority} 组的 ${serving.length} 个渠道按有效权重分流。`;
  }
  const down = (active?.candidates ?? []).filter(
    (c) => c.status === "excluded" && c.reason !== "route_disabled" && c.reason !== "channel_disabled",
  );
  const tired = serving.filter((c) => c.keys.some((k) => k.status !== "ready"));
  const notes = [
    down.length ? `${down.map((c) => `「${c.channel_name ?? c.channel_id}」`).join("")}暂时不可用` : "",
    tired.length ? `${tired.map((c) => `「${c.channel_name ?? c.channel_id}」`).join("")}有密钥在冷却或待探测恢复` : "",
  ].filter(Boolean);
  if (active && notes.length) text = `${text}${notes.join("，")}。`;
  const Icon = health === "ok" ? GitBranch : AlertTriangle;
  return (
    <div
      className="flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs"
      style={{
        borderColor: health === "ok" ? "var(--border)" : health === "degraded" ? "var(--warning-border)" : "var(--danger-border)",
        background: health === "ok" ? "var(--surface-muted)" : health === "degraded" ? "var(--warning-soft)" : "var(--danger-soft)",
      }}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0" style={{ color: healthTone[health].color }} />
      <span className="text-[var(--text)]">{text}</span>
    </div>
  );
}

type ActualShare = Map<string, number>;

function ShareBars({
  candidates,
  all,
  actual,
  colors,
}: {
  candidates: PlanCandidate[];
  all: PlanCandidate[];
  actual?: ActualShare;
  colors: Map<string, string>;
}) {
  const actualTotal = actual ? [...actual.values()].reduce((a, b) => a + b, 0) : 0;
  const rows: { label: string; parts: { id: string; name: string; value: number; color: string }[]; note?: string }[] = [
    {
      label: "预期分配",
      parts: candidates.map((c) => ({ id: c.channel_id, name: c.channel_name ?? c.channel_id, value: c.share ?? 0, color: colors.get(c.route_id)! })),
    },
  ];
  if (actual && actualTotal > 0) {
    const ids = [...actual.keys()].sort((a, b) => (actual.get(b) ?? 0) - (actual.get(a) ?? 0));
    rows.push({
      label: "近 1 小时实际",
      note: `${actualTotal} 次请求`,
      parts: ids.map((id) => {
        const match = all.find((c) => c.channel_id === id);
        return {
          id,
          name: match?.channel_name ?? id,
          value: (actual.get(id) ?? 0) / actualTotal,
          color: match ? colors.get(match.route_id)! : "var(--series-other)",
        };
      }),
    });
  }
  return (
    <div className="space-y-2.5">
      {rows.map((row) => (
        <div key={row.label} className="grid grid-cols-[84px_1fr] items-center gap-3">
          <div className="text-[11px] text-[var(--text-muted)]">
            {row.label}
            {row.note && <div className="text-[10px]">{row.note}</div>}
          </div>
          <div className="flex h-6 gap-0.5 overflow-hidden rounded-md bg-[var(--surface-muted)]">
            {row.parts
              .filter((part) => part.value > 0)
              .map((part) => (
                <div
                  key={part.id}
                  className="flex min-w-0 items-center overflow-hidden px-1.5 text-[10px] font-medium text-white"
                  style={{ width: `${part.value * 100}%`, background: part.color }}
                  title={`${part.name} ${percentFormat.format(part.value)}`}
                >
                  <span className="truncate">
                    {part.value >= 0.12 ? `${part.name} ${percentFormat.format(part.value)}` : ""}
                  </span>
                </div>
              ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function KeyChip({ k, highlight }: { k: PlanKey; highlight: boolean }) {
  const state = keyStatus[k.status];
  const detail = [
    state.label,
    k.remaining_ms > 0 ? `剩余 ${cooldown(k.remaining_ms)}` : "",
    `近期成功率 ${percentFormat.format(k.success_ewma)}`,
    k.latency_ms > 0 ? `首包延迟均值 ${Math.round(k.latency_ms)} ms` : "",
    k.failures > 0 ? `连续失败 ${k.failures} 次` : "",
    `健康系数 ${k.health_factor.toFixed(2)}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span
      title={highlight && k.next ? `${detail} · 该渠道的下一个请求使用这把密钥` : detail}
      className={cn(
        "inline-flex max-w-[180px] items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px]",
        highlight && k.next ? "border-[var(--primary-border)] bg-[var(--primary-soft)]" : "border-[var(--border)]",
      )}
    >
      <i className="size-1.5 shrink-0 rounded-full" style={{ background: state.color }} />
      <span className="truncate text-[var(--text-secondary)]">{k.name || k.id}</span>
      {k.status !== "ready" && (
        <span className="shrink-0" style={{ color: state.color }}>
          {k.status === "half_open" ? "半开" : k.remaining_ms > 0 ? cooldown(k.remaining_ms) : state.label.slice(0, 4)}
        </span>
      )}
    </span>
  );
}

function Factor({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <span title={hint} className="inline-flex items-baseline gap-0.5">
      <span className="text-[var(--text-muted)]">{label}</span>
      <span className="font-mono text-[var(--text)]">{value}</span>
    </span>
  );
}

function CandidateRow({
  candidate,
  color,
  onReset,
  resetting,
}: {
  candidate: PlanCandidate;
  color: string;
  onReset: (candidate: PlanCandidate) => void;
  resetting: boolean;
}) {
  const ready = candidate.status === "ready";
  const blocked = candidate.keys.some((k) => ["breaker_open", "quarantined", "throttled", "unreachable", "half_open"].includes(k.status));
  const load = candidate.limit ? (candidate.in_flight ?? 0) / candidate.limit : 0;
  return (
    <div
      className={cn(
        "grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_90px_110px] md:items-center",
        !ready && "bg-[var(--surface-muted)]/40",
      )}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className="mt-1 size-2.5 shrink-0 rounded-[3px]"
          style={{ background: ready ? color : "transparent", border: ready ? undefined : "1.5px dashed var(--border-strong)" }}
        />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={cn("truncate text-xs font-semibold", ready ? "text-[var(--text)]" : "text-[var(--text-secondary)]")}>
              {candidate.channel_name ?? candidate.channel_id}
            </span>
            {candidate.provider && <span className="text-[10px] text-[var(--text-muted)]">{providerLabels[candidate.provider]}</span>}
            {candidate.next && <Badge tone="primary">下一个请求</Badge>}
          </div>
          <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]" title={candidate.upstream_model}>
            → {candidate.upstream_model}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {candidate.keys.map((k) => (
              <KeyChip key={k.id} k={k} highlight={ready && candidate.keys.length > 1} />
            ))}
          </div>
        </div>
      </div>

      <div className="min-w-0 text-[11px]">
        {ready ? (
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <Factor
              label="权重"
              value={String(candidate.base_weight)}
              hint={candidate.weight_source === "route" ? "在模型路由上单独设置的权重" : "沿用渠道的默认权重"}
            />
            <span className="text-[var(--text-muted)]">×</span>
            <Factor
              label="健康"
              value={(candidate.health_factor ?? 1).toFixed(2)}
              hint="由近期成功率和首包延迟算出，范围 0.1–1"
            />
            <span className="text-[var(--text-muted)]">×</span>
            <Factor
              label="负载"
              value={(candidate.load_factor ?? 1).toFixed(2)}
              hint="在途请求越多越低：1 − 0.5 × 在途 / 并发上限"
            />
            <span className="text-[var(--text-muted)]">=</span>
            <span className="font-mono font-semibold text-[var(--text)]">{((candidate.effective_weight ?? 0) / 100).toFixed(2)}</span>
          </div>
        ) : (
          <div className={cn(candidate.status === "excluded" ? "text-[var(--danger)]" : "text-[var(--text-muted)]")}>
            {candidateReasons[candidate.reason ?? ""] ?? candidate.reason}
            {candidate.reason === "concurrency_full" && ` (${candidate.in_flight}/${candidate.limit})`}
          </div>
        )}
        <div className="mt-1 text-[10px] text-[var(--text-muted)]">
          优先级 {candidate.priority}（{candidate.priority_source === "route" ? "路由设置" : "渠道默认"}）
        </div>
      </div>

      <div className="text-[11px]">
        <div className="mb-1 flex justify-between text-[10px] text-[var(--text-muted)]">
          <span>并发</span>
          <span className="font-mono">
            {candidate.in_flight ?? 0}/{candidate.limit ?? "–"}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-muted)]">
          <div
            className="h-full rounded-full"
            style={{
              width: `${Math.min(100, load * 100)}%`,
              background: load >= 1 ? "var(--danger)" : load >= 0.7 ? "var(--warning)" : "var(--success)",
            }}
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 md:justify-end">
        {ready ? (
          <span className="font-mono text-lg font-semibold tabular-nums" style={{ color }}>
            {percentFormat.format(candidate.share ?? 0)}
          </span>
        ) : (
          <span className="text-xs text-[var(--text-muted)]">{candidate.status === "standby" ? "备用" : "不参与"}</span>
        )}
        {blocked && (
          <Button
            variant="ghost"
            size="xs"
            disabled={resetting}
            icon={<RotateCcw className="h-3 w-3" />}
            onClick={() => onReset(candidate)}
            title="清除该渠道所有密钥的熔断、限流与隔离状态"
          >
            重置
          </Button>
        )}
      </div>
    </div>
  );
}

function PlanDetail({ plan, onReset, resetting }: { plan: RoutingPlan; onReset: (c: PlanCandidate) => void; resetting: boolean }) {
  const from = useMemo(() => Math.floor(Date.now() / 1000) - 3600, [plan.model, plan.api]); // eslint-disable-line react-hooks/exhaustive-deps
  const isPattern = plan.model.includes("*");
  const stats = useResource<{ by_channel?: { channel_id: string | null; requests: number }[] }>(
    isPattern ? null : query("/stats", { model: plan.model, api: plan.api, from }),
  );
  const actual = useMemo(() => {
    const map: ActualShare = new Map();
    for (const row of stats.data?.by_channel ?? []) if (row.channel_id && row.requests) map.set(row.channel_id, row.requests);
    return map;
  }, [stats.data]);
  const active = plan.tiers.find((tier) => tier.active);
  const serving = active?.candidates.filter((c) => c.status === "ready") ?? [];
  const colors = new Map<string, string>();
  plan.tiers.flatMap((tier) => tier.candidates).forEach((c, index) => colors.set(c.route_id, seriesColors[index % seriesColors.length]));

  return (
    <div className="space-y-4">
      <Card className="space-y-4 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <ModelName model={plan.model} className="text-sm font-semibold text-[var(--text)]" />
          <Badge>{apiLabels[plan.api]}</Badge>
          {plan.pattern !== plan.model && <Badge tone="primary">经通配路由 {plan.pattern}</Badge>}
          <PanelLink href={query("/logs", { model: plan.model })} className="ml-auto">
            查看请求
          </PanelLink>
        </div>
        <Verdict plan={plan} />
        {serving.length > 0 && <ShareBars candidates={serving} all={plan.tiers.flatMap((tier) => tier.candidates)} actual={actual} colors={colors} />}
        {serving.length > 0 && (
          <p className="text-[11px] text-[var(--text-muted)]">
            预期分配不含会话亲和与前缀亲和：长会话会固定在同一账号，实际分布因此可能偏离。
          </p>
        )}
      </Card>

      {plan.tiers.map((tier, index) => {
        const next = plan.tiers[index + 1];
        const label = tier.active
          ? "生效中"
          : plan.active_priority !== null && tier.priority > plan.active_priority
            ? "不可用"
            : plan.failover_blocked
              ? "不会使用"
              : "备用";
        return (
          <div key={tier.priority}>
            <Card className={cn("overflow-hidden", tier.active && "ring-1 ring-[var(--primary-border)]")}>
              <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-2.5">
                <Layers className="size-3.5 text-[var(--text-muted)]" />
                <span className="text-xs font-semibold text-[var(--text)]">优先级 {tier.priority}</span>
                <Badge tone={tier.active ? "primary" : label === "不可用" ? "bad" : "neutral"}>{label}</Badge>
                <span className="ml-auto text-[11px] text-[var(--text-muted)]">{tier.candidates.length} 个候选</span>
              </div>
              <div className="divide-y divide-[var(--border)]">
                {tier.candidates.map((candidate) => (
                  <CandidateRow
                    key={candidate.route_id}
                    candidate={candidate}
                    color={colors.get(candidate.route_id)!}
                    onReset={onReset}
                    resetting={resetting}
                  />
                ))}
              </div>
            </Card>
            {next && (
              <div className="flex items-center justify-center gap-1.5 py-1.5 text-[10px] text-[var(--text-muted)]">
                <ArrowDown className="size-3" />
                {plan.failover_blocked ? "未开启故障转移，不会降级" : "整组不可用时降级到"}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------------------------

export function Scheduling() {
  const api = useApi();
  const plans = useResource<RoutingPlans>("/routing/plan", "plan");
  const [selected, setSelected] = useState<string>();
  const [live, setLive] = useState(true);
  const reset = useAction();
  const { refresh } = plans;

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [live, refresh]);

  const list = plans.data?.plans ?? [];
  const current = list.find((plan) => planKey(plan) === selected) ?? list[0];
  const counts = list.reduce(
    (acc, plan) => {
      acc[planHealth(plan)] += 1;
      return acc;
    },
    { ok: 0, degraded: 0, down: 0 } as Record<PlanHealth, number>,
  );

  async function onReset(candidate: PlanCandidate) {
    await reset.run(async () => {
      await api(`/channels/${encodeURIComponent(candidate.channel_id)}/reset`, { method: "POST" });
      toast.success(`已清除「${candidate.channel_name ?? candidate.channel_id}」的熔断、限流与隔离状态`);
      refresh();
    });
  }

  if (!plans.data) return plans.error ? <ErrorBox>{plans.error}</ErrorBox> : <Loading />;

  return (
    <div className="space-y-4">
      <RulesStrip settings={plans.data.settings} />
      <ErrorBox>{plans.error || reset.error}</ErrorBox>

      {list.length === 0 ? (
        <Card>
          <Empty title="还没有模型路由" description="在「模型与路由」里把公开模型映射到渠道后，这里会显示每个模型的调度方案。" />
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            {(Object.keys(counts) as PlanHealth[]).map((key) => (
              <span key={key} className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                <i className="size-2 rounded-full" style={{ background: healthTone[key].color }} />
                {healthTone[key].label} <b className="font-mono text-[var(--text)]">{counts[key]}</b>
              </span>
            ))}
            <label className="ml-auto inline-flex cursor-pointer items-center gap-2 text-[var(--text-muted)]">
              <Switch checked={live} onChange={setLive} aria-label="自动刷新" />
              每 5 秒刷新
            </label>
          </div>
          <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
            <ModelList plans={list} selected={current && planKey(current)} onSelect={setSelected} />
            {current && <PlanDetail key={planKey(current)} plan={current} onReset={onReset} resetting={reset.busy} />}
          </div>
        </>
      )}
    </div>
  );
}

