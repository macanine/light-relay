"use client";

import {
  Activity,
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  History,
  Pause,
  Play,
  Radio,
  Server,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useMemo, useState } from "react";
import { errorMessage, useApi, useResource } from "../lib/api";
import { useRoutingStream } from "../lib/routing-stream";
import { apiLabels, errorLabel, formatDate, formatMs, label, outcomeLabel, query } from "../lib/types";
import type { Channel, RouteEvent } from "../lib/types";
import { Scheduling, selectionReasons } from "./scheduling";
import { Badge, Button, Details, Empty, ErrorBox, Input, Loading, Panel, PanelLink, Switch, Tabs, cn } from "./ui";

const graph = [
  { name: "请求接收", icon: Radio, stages: ["received", "model_mapped"] },
  {
    name: "路由策略",
    icon: GitBranch,
    stages: ["session_identified", "candidates_filtered", "prefix_matched", "migration"],
  },
  {
    name: "上游调度",
    icon: Server,
    stages: ["channel_selected", "upstream_sent", "upstream_response", "first_token", "failover", "health"],
  },
  { name: "结果输出", icon: Activity, stages: ["finished"] },
];

const descriptions: Record<string, string> = {
  received: "已收到请求",
  model_mapped: "已完成模型映射",
  session_identified: "已识别会话",
  prefix_matched: "已评估前缀",
  candidates_filtered: "已筛选候选渠道",
  channel_selected: "已选择渠道",
  upstream_sent: "已发送至上游",
  upstream_response: "上游已响应",
  first_token: "已收到首个数据片段",
  failover: "故障转移",
  migration: "已迁移会话",
  finished: "请求已结束",
  health: "渠道健康状态更新",
};

const selectionShort: Record<string, string> = {
  hard_binding: "资源硬绑定",
  session_affinity: "会话亲和",
  prefix_affinity: "前缀亲和",
  only_candidate: "唯一候选",
  weighted_round_robin: "加权轮询",
};

const streamLabels = { connecting: "连接中", live: "实时推送中", reconnecting: "重连中", paused: "已暂停" };

function eventStatus(event?: RouteEvent) {
  const detail = event?.detail as { outcome?: string } | undefined;
  if (event?.stage === "finished") {
    switch (detail?.outcome) {
      case "failed":
        return { text: "请求失败", tone: "bad" as const };
      case "cancelled":
        return { text: "请求已取消", tone: "warn" as const };
      case "incomplete":
        return { text: "请求未完成", tone: "warn" as const };
      case "success":
        return { text: "请求成功", tone: "good" as const };
    }
  }
  if (event?.stage === "failover") return { text: descriptions.failover, tone: "warn" as const };
  if (event?.stage === "channel_selected") {
    const detail = (event.detail ?? {}) as { reason?: string; degraded?: boolean };
    const why = detail.reason ? selectionShort[detail.reason] : undefined;
    return {
      text: `已选择渠道${why ? ` · ${why}` : ""}${detail.degraded ? " · 已降级" : ""}`,
      tone: detail.degraded ? ("warn" as const) : ("neutral" as const),
    };
  }
  return { text: event ? descriptions[event.stage] ?? label(event.stage) : "", tone: "neutral" as const };
}

function RouteGraph({
  event,
  names,
  reduced,
}: {
  event?: RouteEvent;
  names: Map<string, string>;
  reduced: boolean;
}) {
  const active = graph.findIndex((node) => node.stages.includes(event?.stage ?? ""));
  const channel = event?.channel_id ? names.get(event.channel_id) ?? event.channel_id : null;
  const status = eventStatus(event);

  const toneActiveStyle =
    status.tone === "bad"
      ? "border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]"
      : status.tone === "warn"
        ? "border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]"
        : "border-[var(--primary-border)] bg-[var(--primary-soft)] text-[var(--primary)]";

  return (
    <div className="p-4 bg-[var(--surface-muted)]/30 space-y-3">
      <ol aria-label="路由阶段" className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] items-center gap-2">
        {graph.map(({ name, icon: Icon }, index) => {
          const isCurrent = active === index;
          return (
            <Fragment key={name}>
              {index > 0 && (
                <li aria-hidden="true" className="hidden md:flex items-center justify-center relative w-8 text-[var(--border-strong)]">
                  <div className={cn("h-px w-full bg-current", isCurrent && "text-[var(--primary)]")} />
                  {isCurrent && !reduced && (
                    <span
                      key={event?.seq}
                      className="route-pulse-dot absolute left-0 h-1.5 w-1.5 rounded-full bg-[var(--primary)]"
                    />
                  )}
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 -ml-1" />
                </li>
              )}
              <li
                aria-current={isCurrent ? "step" : undefined}
                className={cn(
                  "flex items-center gap-3 rounded-xl border p-3 transition-colors bg-[var(--surface)]",
                  isCurrent ? toneActiveStyle : "border-[var(--border)] text-[var(--text)]",
                )}
              >
                <div
                  className={cn(
                    "grid h-8 w-8 shrink-0 place-items-center rounded-lg",
                    isCurrent ? "bg-white/60 dark:bg-black/20" : "bg-[var(--surface-muted)] text-[var(--text-muted)]",
                  )}
                >
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold truncate">{name}</div>
                  <div className="text-[11px] opacity-80 truncate">
                    {isCurrent && event ? status.text : "等待阶段"}
                  </div>
                </div>
              </li>
            </Fragment>
          );
        })}
      </ol>

      {event && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
          {channel && <Badge tone={status.tone}>{channel}</Badge>}
          <code className="mono text-[11px] break-all">{event.request_id}</code>
        </div>
      )}
    </div>
  );
}

const eventFieldLabels: Record<string, string> = {
  api: "接口",
  model: "模型",
  upstream_model: "上游模型",
  candidate_count: "匹配路由数",
  config_version: "配置版本",
  eligible: "符合条件的路由数",
  enabled: "关联启用渠道的路由数",
  present: "已识别会话",
  bound: "命中会话绑定",
  hard_bound: "固定渠道",
  depth: "前缀深度",
  affinity: "命中亲和性",
  attempt: "尝试序号",
  from: "原渠道",
  session_id: "会话 ID",
  prefix_opportunity_loss: "前缀机会损失",
  unit: "单位",
  status: "HTTP 状态",
  outcome: "结果",
  elapsed_ms: "耗时",
  reason: "原因",
  error: "错误",
  priority: "优先级",
  degraded: "已降级到低优先级",
  effective_weight: "有效权重",
  tier_size: "同组候选数",
  excluded: "本次已排除的账号数",
  upstream_key_id: "上游密钥",
  from_upstream_key_id: "原上游密钥",
};

function EventDetail({ detail, names }: { detail: unknown; names: Map<string, string> }) {
  const [open, setOpen] = useState(false);
  const fields = detail && typeof detail === "object" && !Array.isArray(detail) ? Object.entries(detail) : [];
  const items = fields.flatMap(([key, value]) => {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return [];
    let text = String(value);
    if (typeof value === "boolean") text = value ? "是" : "否";
    if (key === "api" && (value === "chat" || value === "responses")) text = apiLabels[value];
    if (key === "from" && typeof value === "string") text = names.get(value) ?? value;
    if (key === "outcome" && typeof value === "string") text = outcomeLabel(value);
    if (key === "elapsed_ms") text = formatMs(value);
    if (key === "unit" && value === "boundaries") text = "边界";
    if (key === "reason" && typeof value === "string") text = selectionReasons[value] ?? errorLabel(value);
    if (key === "effective_weight" && typeof value === "number") text = (value / 100).toFixed(2);
    return [{ key, label: eventFieldLabels[key] ?? label(key), text }];
  });

  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
      >
        <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
        <span>事件详情</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {items.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {items.map((item) => (
                <div key={item.key} className="rounded-lg border border-[var(--border)] bg-[var(--surface-muted)]/40 px-2.5 py-1.5 text-[11px]">
                  <div className="text-[var(--text-muted)]">{item.label}</div>
                  <div className="font-medium text-[var(--text)] break-all">{item.text}</div>
                </div>
              ))}
            </div>
          )}
          <Details value={detail} title="原始事件字段" />
        </div>
      )}
    </div>
  );
}

function EventList({
  events,
  activeSeq,
  names,
  replay,
  select,
}: {
  events: RouteEvent[];
  activeSeq?: number;
  names: Map<string, string>;
  replay?: (id: string) => void;
  select?: (index: number) => void;
}) {
  return (
    <div className="divide-y divide-[var(--border)]">
      {events.map((event, index) => {
        const status = eventStatus(event);
        const active = event.seq === activeSeq;
        const dotColor =
          status.tone === "bad"
            ? "bg-[var(--danger)]"
            : status.tone === "warn"
              ? "bg-[var(--warning)]"
              : status.tone === "good"
                ? "bg-[var(--success)]"
                : active
                  ? "bg-[var(--primary)]"
                  : "bg-[var(--border-strong)]";

        return (
          <div
            key={event.seq}
            className={cn(
              "flex items-start justify-between gap-3 px-4 py-3 transition-colors",
              active && "bg-[var(--primary-soft)]/30",
            )}
          >
            <div className="flex items-start gap-3 min-w-0 flex-1">
              <span className={cn("mt-1.5 h-2 w-2 rounded-full shrink-0", dotColor)} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {select ? (
                    <button
                      type="button"
                      onClick={() => select(index)}
                      className="font-semibold text-[var(--primary)] hover:underline cursor-pointer"
                    >
                      {status.text}
                    </button>
                  ) : (
                    <strong className="font-semibold text-[var(--text)]">{status.text}</strong>
                  )}
                  {event.channel_id && <Badge>{names.get(event.channel_id) ?? event.channel_id}</Badge>}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span>{formatDate(event.at)}</span>
                  <span>#{event.seq}</span>
                  {replay && <code className="mono">{event.request_id}</code>}
                </div>
                {event.detail != null && <EventDetail detail={event.detail} names={names} />}
              </div>
            </div>
            {replay && (
              <Button
                variant="ghost"
                size="xs"
                icon={<History className="h-3.5 w-3.5" />}
                onClick={() => replay(event.request_id)}
              >
                回放
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}

type RequestGroup = {
  id: string;
  events: RouteEvent[];
  latest: RouteEvent;
  model?: string;
  channelId?: string;
  finished?: { outcome?: string; status?: number; elapsed_ms?: number; error?: string };
  failovers: number;
  reason?: string;
  degraded?: boolean;
};

/** Collapses the flat event stream into one entry per request, most recently active first. */
function groupByRequest(events: RouteEvent[]): RequestGroup[] {
  const groups = new Map<string, RequestGroup>();
  for (const event of events) {
    let group = groups.get(event.request_id);
    if (!group) {
      group = { id: event.request_id, events: [], latest: event, failovers: 0 };
      groups.set(event.request_id, group);
    }
    group.events.push(event);
    group.latest = event;
    const detail = (event.detail ?? {}) as Record<string, unknown>;
    if (event.stage === "model_mapped" && typeof detail.model === "string") group.model = detail.model;
    if (event.stage === "health" && typeof detail.model === "string") group.model ??= detail.model;
    if (event.channel_id) group.channelId = event.channel_id;
    if (event.stage === "failover") group.failovers += 1;
    if (event.stage === "channel_selected") {
      group.reason = typeof detail.reason === "string" ? detail.reason : undefined;
      group.degraded = detail.degraded === true;
    }
    if (event.stage === "finished") group.finished = detail as RequestGroup["finished"];
  }
  return [...groups.values()].sort((left, right) => right.latest.seq - left.latest.seq);
}

const stageShort: Record<string, string> = {
  received: "接收",
  model_mapped: "映射",
  session_identified: "会话",
  candidates_filtered: "筛选",
  prefix_matched: "前缀",
  channel_selected: "选路",
  upstream_sent: "发送",
  upstream_response: "响应",
  first_token: "首包",
  failover: "切换",
  migration: "迁移",
  finished: "结束",
  health: "探测",
};

function RequestRow({
  group,
  names,
  replay,
}: {
  group: RequestGroup;
  names: Map<string, string>;
  replay: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const finished = group.finished;
  const status = finished
    ? eventStatus(group.events.find((event) => event.stage === "finished"))
    : { text: group.latest.stage === "health" ? descriptions.health : "进行中", tone: "neutral" as const };
  const dotColor = {
    bad: "bg-[var(--danger)]",
    warn: "bg-[var(--warning)]",
    good: "bg-[var(--success)]",
    neutral: finished ? "bg-[var(--border-strong)]" : "bg-[var(--primary)] animate-pulse",
  }[status.tone];
  const stages = group.events.map((event) => event.stage);

  return (
    <div className="px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", dotColor)} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <strong className="font-semibold text-[var(--text)]">{group.model ?? "未知模型"}</strong>
              {group.channelId && <Badge>{names.get(group.channelId) ?? group.channelId}</Badge>}
              <Badge tone={status.tone}>{status.text}</Badge>
              {finished?.status != null && <span className="text-[var(--text-muted)]">HTTP {finished.status}</span>}
              {finished?.elapsed_ms != null && <span className="text-[var(--text-muted)]">{formatMs(finished.elapsed_ms)}</span>}
              {group.failovers > 0 && <Badge tone="warn">切换 {group.failovers} 次</Badge>}
              {group.reason && (
                <span className="text-[11px] text-[var(--text-muted)]" title={selectionReasons[group.reason]}>
                  {selectionShort[group.reason] ?? group.reason}
                  {group.degraded ? " · 已降级" : ""}
                </span>
              )}
              {finished?.error && <span className="text-[var(--danger)]">{errorLabel(finished.error)}</span>}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-muted)]">
              <span>{formatDate(group.latest.at)}</span>
              <code className="mono">{group.id}</code>
            </div>
            <ol aria-label="已经过的阶段" className="mt-1.5 flex flex-wrap items-center gap-1">
              {stages.map((stage, index) => (
                <li
                  key={`${stage}-${index}`}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[10px]",
                    stage === "failover"
                      ? "bg-[var(--warning-soft)] text-[var(--warning)]"
                      : "bg-[var(--surface-muted)] text-[var(--text-secondary)]",
                  )}
                >
                  {stageShort[stage] ?? label(stage)}
                </li>
              ))}
            </ol>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            aria-expanded={open}
            icon={<ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? "收起" : "事件"}
          </Button>
          <Button variant="ghost" size="xs" icon={<History className="h-3.5 w-3.5" />} onClick={() => replay(group.id)}>
            回放
          </Button>
        </div>
      </div>
      {open && (
        <div className="mt-2 rounded-lg border border-[var(--border)]">
          <EventList events={group.events} names={names} />
        </div>
      )}
    </div>
  );
}

type Step = { tone: "neutral" | "good" | "warn" | "bad"; title: string; detail?: string };

/** The request's routing decisions, read from its events, as plain sentences in order. */
function decisionSteps(events: RouteEvent[], names: Map<string, string>): Step[] {
  const steps: Step[] = [];
  const name = (id?: unknown) => (typeof id === "string" ? names.get(id) ?? id : "未知渠道");
  for (const event of events) {
    const d = (event.detail ?? {}) as Record<string, unknown>;
    switch (event.stage) {
      case "model_mapped":
        steps.push({
          tone: d.candidate_count ? "neutral" : "bad",
          title: `请求模型「${d.model ?? "?"}」匹配到 ${d.candidate_count ?? 0} 条路由`,
          detail: d.candidate_count ? undefined : "没有路由，返回 model_not_found",
        });
        break;
      case "session_identified":
        steps.push({
          tone: "neutral",
          title: d.hard_bound
            ? "请求引用了上游资源，只能发往创建它的账号"
            : d.bound
              ? "识别到会话，且有上次使用的账号，优先回到该账号"
              : d.present
                ? "识别到会话，但还没有绑定账号"
                : "没有识别到会话标识，不做会话亲和",
        });
        break;
      case "candidates_filtered":
        steps.push({
          tone: d.eligible ? "neutral" : "bad",
          title: `${d.enabled ?? 0} 条路由的渠道已启用，其中 ${d.eligible ?? 0} 条支持本次请求的协议与参数`,
        });
        break;
      case "failover":
        steps.push({
          tone: "warn",
          title: `「${name(d.from)}」失败，切换上游`,
          detail: typeof d.reason === "string" ? errorLabel(d.reason) : undefined,
        });
        break;
      case "channel_selected": {
        const reason = typeof d.reason === "string" ? selectionReasons[d.reason] : undefined;
        const facts = [
          typeof d.priority === "number" ? `优先级 ${d.priority}` : "",
          typeof d.tier_size === "number" ? `同组 ${d.tier_size} 个可用候选` : "",
          typeof d.effective_weight === "number" && d.reason === "weighted_round_robin"
            ? `有效权重 ${(d.effective_weight / 100).toFixed(2)}`
            : "",
          d.degraded ? "高优先级组不可用，已降级" : "",
        ].filter(Boolean);
        steps.push({
          tone: d.degraded ? "warn" : "neutral",
          title: `第 ${d.attempt ?? 1} 次尝试：选择「${name(event.channel_id)}」${d.upstream_model ? ` → ${d.upstream_model}` : ""}`,
          detail: [reason, facts.join(" · ")].filter(Boolean).join("；"),
        });
        break;
      }
      case "upstream_response":
        if (typeof d.status === "number" && d.status >= 400)
          steps.push({ tone: "warn", title: `上游返回 HTTP ${d.status}` });
        break;
      case "migration":
        steps.push({
          tone: "warn",
          title: `会话从「${name(d.from)}」迁移到「${name(event.channel_id)}」`,
          detail: typeof d.prefix_opportunity_loss === "number" ? `损失前缀深度 ${d.prefix_opportunity_loss}` : undefined,
        });
        break;
      case "finished": {
        const outcome = typeof d.outcome === "string" ? d.outcome : "";
        steps.push({
          tone: outcome === "success" ? "good" : outcome === "failed" ? "bad" : "warn",
          title: `${outcomeLabel(outcome)}${typeof d.status === "number" ? ` · HTTP ${d.status}` : ""}${typeof d.elapsed_ms === "number" ? ` · ${formatMs(d.elapsed_ms)}` : ""}`,
          detail: typeof d.error === "string" && d.error ? errorLabel(d.error) : undefined,
        });
        break;
      }
    }
  }
  return steps;
}

const stepColor = { neutral: "var(--primary)", good: "var(--success)", warn: "var(--warning)", bad: "var(--danger)" };

function DecisionSummary({ events, names }: { events: RouteEvent[]; names: Map<string, string> }) {
  const steps = decisionSteps(events, names);
  if (!steps.length) return null;
  return (
    <Panel title="调度决策" detail="从路由事件还原的选路过程">
      <ol className="relative space-y-3 p-4">
        {steps.map((step, index) => (
          <li key={index} className="relative flex gap-3">
            {index < steps.length - 1 && (
              <span aria-hidden className="absolute left-[7px] top-4 h-[calc(100%+4px)] w-px bg-[var(--border)]" />
            )}
            <span
              className="relative mt-0.5 flex size-[15px] shrink-0 items-center justify-center rounded-full border-2 bg-[var(--surface)]"
              style={{ borderColor: stepColor[step.tone] }}
            >
              <span className="size-1.5 rounded-full" style={{ background: stepColor[step.tone] }} />
            </span>
            <div className="min-w-0 text-xs">
              <div className="font-medium text-[var(--text)]">{step.title}</div>
              {step.detail && <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">{step.detail}</div>}
            </div>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

function Replay({ id, names, reduced }: { id: string; names: Map<string, string>; reduced: boolean }) {
  const api = useApi();
  const [events, setEvents] = useState<RouteEvent[]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const rows: RouteEvent[] = [];
      let after = 0;
      try {
        while (!controller.signal.aborted) {
          const page = await api<RouteEvent[]>(query("/routing/history", { request_id: id, after, limit: 1000 }), {
            signal: controller.signal,
          });
          if (!page.length) break;
          page.sort((left, right) => left.seq - right.seq);
          const newest = page[page.length - 1].seq;
          if (newest <= after) throw new Error("路由历史记录没有返回更新的事件");
          rows.push(...page.filter((event) => event.seq > after));
          after = newest;
          if (page.length < 1000) break;
        }
        if (!controller.signal.aborted) setEvents(rows);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorMessage(err));
      }
    }
    void load();
    return () => controller.abort();
  }, [api, id, retry]);

  const event = events?.[index];
  const next = events?.[index + 1];

  useEffect(() => {
    if (!playing || !event || !next) return;
    const delay = Math.max(550, Math.min(3000, (next.at - event.at) * 1000));
    const timer = setTimeout(() => setIndex(index + 1), delay);
    return () => clearTimeout(timer);
  }, [event, index, next, playing]);

  function jump(step: number) {
    setPlaying(false);
    setIndex(step);
  }

  return (
    <div className="space-y-4">
      <Panel
        title="请求路由回放"
        detail={id}
        action={<PanelLink href={query("/logs", { request_id: id })}>查看日志</PanelLink>}
      >
        <ErrorBox className="m-4">{error}</ErrorBox>
        {error && (
          <div className="px-4 pb-4">
            <Button
              onClick={() => {
                setError("");
                setRetry((a) => a + 1);
              }}
            >
              重新加载
            </Button>
          </div>
        )}
        {!events && !error && <Loading title="正在加载已记录的事件…" />}
        {events?.length === 0 && <Empty title="此请求暂无路由事件" />}
        {events && events.length > 0 && (
          <>
            <RouteGraph event={event} names={names} reduced={reduced} />
            <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] px-4 py-3">
              <Button
                variant="outline"
                size="xs"
                aria-label="上一条事件"
                disabled={index === 0}
                icon={<ChevronLeft className="h-3.5 w-3.5" />}
                onClick={() => jump(index - 1)}
              />
              <Button
                variant="outline"
                size="xs"
                disabled={events.length < 2}
                icon={playing && next ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                onClick={() => {
                  if (playing && next) {
                    setPlaying(false);
                    return;
                  }
                  if (!next) setIndex(0);
                  setPlaying(true);
                }}
              >
                {playing && next ? "暂停" : index === events.length - 1 ? "重新播放" : "播放"}
              </Button>
              <Button
                variant="outline"
                size="xs"
                aria-label="下一条事件"
                disabled={!next}
                icon={<ChevronRight className="h-3.5 w-3.5" />}
                onClick={() => jump(index + 1)}
              />
              <input
                type="range"
                aria-label="回放进度"
                min={0}
                max={Math.max(1, events.length - 1)}
                value={index}
                disabled={events.length < 2}
                onChange={(e) => jump(Number(e.target.value))}
                className="flex-1 min-w-[120px] accent-[var(--primary)]"
              />
              <span className="mono text-xs text-[var(--text-muted)] tabular-nums">
                {index + 1} / {events.length}
              </span>
            </div>
          </>
        )}
      </Panel>
      {events && events.length > 0 && <DecisionSummary events={events} names={names} />}
      {events && events.length > 0 && (
        <Panel title="事件时间线">
          <EventList events={events} activeSeq={event?.seq} names={names} select={jump} />
        </Panel>
      )}
    </div>
  );
}

export function Routing({ requestId, onSessionExpired }: { requestId?: string; onSessionExpired: () => void }) {
  const router = useRouter();
  const [paused, setPaused] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [searchId, setSearchId] = useState(requestId ?? "");
  const channels = useResource<Channel[]>("/channels");
  const names = useMemo(() => new Map((channels.data ?? []).map((c) => [c.id, c.name])), [channels.data]);
  const [view, setView] = useState<"plan" | "live">("plan");
  const { events, connection } = useRoutingStream(!requestId && view === "live" && !paused, onSessionExpired);
  const current = events[events.length - 1];
  const requests = useMemo(() => groupByRequest(events), [events]);

  function replay(value: string) {
    router.push(query("/routing", { request_id: value }));
  }

  return (
    <div className="space-y-4">
      {!requestId && (
        <Tabs
          activeKey={view}
          onChange={(key) => setView(key as "plan" | "live")}
          items={[
            { key: "plan", label: "调度总览" },
            { key: "live", label: "实时请求流" },
          ]}
        />
      )}
      <div className={cn("flex flex-wrap items-center justify-between gap-3", !requestId && view === "plan" && "hidden")}>
        <form
          className="flex items-center gap-2 flex-1 max-w-md"
          onSubmit={(e) => {
            e.preventDefault();
            if (searchId.trim()) replay(searchId.trim());
          }}
        >
          <Input
            placeholder="输入请求 ID 回放路由轨迹…"
            value={searchId}
            onChange={(e) => setSearchId(e.target.value)}
            className="mono text-xs"
          />
          <Button type="submit" variant="outline" disabled={!searchId.trim()} icon={<History className="h-3.5 w-3.5" />}>
            回放
          </Button>
        </form>

        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-[var(--text-muted)] cursor-pointer">
            <Switch checked={reduced} onChange={setReduced} aria-label="减少动态效果" />
            <span>减弱动画</span>
          </label>
          {requestId ? (
            <Button variant="primary" icon={<Radio className="h-3.5 w-3.5" />} onClick={() => router.push("/routing")}>
              返回实时流
            </Button>
          ) : (
            <Button
              variant="outline"
              icon={paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              onClick={() => setPaused(!paused)}
            >
              {paused ? "恢复实时推送" : "暂停推送"}
            </Button>
          )}
        </div>
      </div>

      <ErrorBox>{channels.error}</ErrorBox>

      {requestId ? (
        <Replay key={requestId} id={requestId} names={names} reduced={reduced} />
      ) : view === "plan" ? (
        <Scheduling />
      ) : (
        <>
          <Panel
            title="实时路由拓扑"
            action={
              <Badge tone={connection === "live" ? "good" : connection === "reconnecting" ? "warn" : "neutral"}>
                {streamLabels[connection]}
              </Badge>
            }
          >
            <RouteGraph event={current} names={names} reduced={reduced} />
          </Panel>
          <Panel title="实时请求流" detail={`最近 ${requests.length} 个请求 · ${events.length} 条事件`}>
            {requests.length ? (
              <div className="divide-y divide-[var(--border)]">
                {requests.map((group) => (
                  <RequestRow key={group.id} group={group} names={names} replay={replay} />
                ))}
              </div>
            ) : (
              <Empty title={paused ? "事件流已暂停" : "等待新的路由事件…"} />
            )}
          </Panel>
        </>
      )}
    </div>
  );
}
