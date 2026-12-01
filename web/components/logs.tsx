"use client";

import { Eye, ListFilter, Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useResource } from "../lib/api";
import {
  apiLabels,
  formatDate,
  formatMs,
  formatNumber,
  outcomeLabel,
  providerLabels,
  query,
} from "../lib/types";
import type { AccessKey, Api, Channel, Data, ModelRoute, Provider, RequestLog } from "../lib/types";
import {
  Badge,
  Button,
  Details,
  Drawer,
  Empty,
  ErrorBox,
  Field,
  Input,
  Loading,
  NativeSelect,
  Outcome,
  Pagination,
  Panel,
  PanelLink,
  Refresh,
  Tabs,
} from "./ui";

const pageSize = 30;
const outcomeOptions = ["success", "failed", "incomplete", "cancelled"].map((value) => ({
  value,
  label: outcomeLabel(value),
}));
const apiOptions = (Object.entries(apiLabels) as [Api, string][]).map(([value, label]) => ({ value, label }));
const providerOptions = (Object.entries(providerLabels) as [Provider, string][]).map(([value, label]) => ({
  value,
  label,
}));

const tokenFields: Record<string, string> = {
  input_tokens: "输入 Token",
  output_tokens: "输出 Token",
  total_tokens: "总 Token",
  cached_tokens: "缓存命中",
  cache_write_tokens: "写入缓存",
  cache_miss_tokens: "缓存未命中",
  eligible_input_tokens: "可参与缓存的输入",
  billed_uncached_input_tokens: "计费的未缓存输入",
  reasoning_tokens: "推理 Token",
};

function UsageView({ usage }: { usage: Data }) {
  return (
    <div className="space-y-3">
      {usage.meter_mismatch === true && <Badge tone="warn">上游用量字段存在不一致</Badge>}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
        {Object.entries(tokenFields).map(([key, label]) => (
          <div key={key} className="rounded-xl border border-[var(--border)] p-3">
            <div className="text-[var(--text-muted)]">{label}</div>
            <div className="mt-1 text-sm font-semibold tabular-nums">{formatNumber(usage[key])}</div>
          </div>
        ))}
        {typeof usage.cost === "number" && (
          <div className="rounded-xl border border-[var(--border)] p-3">
            <div className="text-[var(--text-muted)]">上游上报费用</div>
            <div className="mt-1 text-sm font-semibold tabular-nums">${usage.cost}</div>
          </div>
        )}
        {typeof usage.source === "string" && (
          <div className="rounded-xl border border-[var(--border)] p-3 col-span-2">
            <div className="text-[var(--text-muted)]">数据来源</div>
            <div className="mt-1 text-xs font-medium mono">{usage.source}</div>
          </div>
        )}
      </div>
      <Details value={usage} title="用量原始 JSON" />
    </div>
  );
}

function LogDetail({
  id,
  channelNames,
  keyNames,
  onClose,
}: {
  id: string;
  channelNames: Map<string, string>;
  keyNames: Map<string, string>;
  onClose: () => void;
}) {
  const entry = useResource<RequestLog>(`/logs/${encodeURIComponent(id)}`);
  const [tab, setTab] = useState("summary");
  const log = entry.data;

  return (
    <Drawer
      title="请求详情"
      subtitle={id}
      widthClass="max-w-3xl"
      onClose={onClose}
      extra={<PanelLink href={query("/routing", { request_id: id })}>回放路由</PanelLink>}
    >
      <div className="space-y-4">
        <ErrorBox>{entry.error}</ErrorBox>
        {entry.loading && <Loading />}
        {log && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Outcome value={log.outcome} />
              <Badge>HTTP {log.status}</Badge>
              <Badge tone="primary">{apiLabels[log.api] ?? log.api}</Badge>
              {log.affinity && <Badge tone="good">命中会话亲和</Badge>}
              {(log.prefix_depth ?? 0) > 0 && <Badge tone="primary">前缀深度 {log.prefix_depth}</Badge>}
              {log.failover && <Badge tone="warn">发生故障转移 ({log.retries ?? 0} 次重试)</Badge>}
            </div>

            <Tabs
              activeKey={tab}
              onChange={setTab}
              items={[
                { key: "summary", label: "概览" },
                { key: "attempts", label: `上游尝试 (${log.attempts?.length ?? 0})` },
                { key: "usage", label: "Token 用量" },
                { key: "raw", label: "原始记录" },
              ]}
            />

            {tab === "summary" && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  {[
                    ["记录时间", formatDate(log.at)],
                    ["网关密钥", log.key_id ? keyNames.get(log.key_id) ?? log.key_id : "–"],
                    ["公开模型", log.model ?? "–"],
                    ["上游模型", log.upstream_model ?? "–"],
                    ["提供商", log.provider ? providerLabels[log.provider] ?? log.provider : "–"],
                    ["命中渠道", log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "–"],
                    ["接收请求体", formatMs(log.request_body_ms)],
                    ["收到上游响应头", formatMs(log.upstream_headers_ms)],
                    ["首个模型数据", formatMs(log.ttft_ms)],
                    ["首个可见文本", formatMs(log.first_text_ms)],
                    ["总耗时", formatMs(log.elapsed_ms)],
                    ["重试次数", formatNumber(log.retries)],
                    ["前缀深度", formatNumber(log.prefix_depth)],
                    ["上游请求 ID", log.upstream_request_id ?? "–"],
                    ["会话摘要", log.session_digest ?? "–"],
                  ].map(([k, v]) => (
                    <div key={k} className="rounded-xl border border-[var(--border)] px-3.5 py-2.5">
                      <div className="text-[11px] text-[var(--text-muted)]">{k}</div>
                      <div className="mt-0.5 font-medium text-[var(--text)] break-all">{v}</div>
                    </div>
                  ))}
                </div>
                {log.error != null && (
                  <ErrorBox>{typeof log.error === "string" ? log.error : JSON.stringify(log.error)}</ErrorBox>
                )}
              </div>
            )}

            {tab === "attempts" && (
              <div className="rounded-xl border border-[var(--border)] overflow-hidden">
                {(log.attempts ?? []).length === 0 ? (
                  <Empty title="没有记录上游尝试" />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">#</th>
                          <th className="px-3 py-2 text-left font-medium">渠道 / 上游模型</th>
                          <th className="px-3 py-2 text-left font-medium">HTTP / 原因</th>
                          <th className="px-3 py-2 text-right font-medium">耗时</th>
                          <th className="px-3 py-2 text-right font-medium">计费提示</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {(log.attempts ?? []).map((attempt, idx) => (
                          <tr key={idx}>
                            <td className="px-3 py-2 tabular-nums">{idx + 1}</td>
                            <td className="px-3 py-2">
                              <div className="font-medium">
                                {typeof attempt.channel_id === "string"
                                  ? channelNames.get(attempt.channel_id) ?? attempt.channel_id
                                  : "–"}
                              </div>
                              <div className="mono text-[11px] text-[var(--text-muted)]">
                                {typeof attempt.upstream_model === "string" ? attempt.upstream_model : "–"}
                              </div>
                            </td>
                            <td className="px-3 py-2">
                              <div>{typeof attempt.status === "number" ? `HTTP ${attempt.status}` : "–"}</div>
                              {typeof attempt.reason === "string" && (
                                <div className="text-[11px] text-[var(--text-muted)]">{attempt.reason}</div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">{formatMs(attempt.elapsed_ms)}</td>
                            <td className="px-3 py-2 text-right">
                              {attempt.possibly_billed === true ? (
                                <Badge tone="warn">可能计费</Badge>
                              ) : attempt.possibly_billed === false ? (
                                "–"
                              ) : (
                                "未知"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {tab === "usage" &&
              (log.usage ? <UsageView usage={log.usage} /> : <Empty title="此请求没有记录 Token 用量" />)}

            {tab === "raw" && <Details value={log} title="完整请求记录 JSON" />}
          </>
        )}
      </div>
    </Drawer>
  );
}

export function Logs({ requestId }: { requestId?: string }) {
  const router = useRouter();
  const [selected, setSelected] = useState(requestId);
  const [offset, setOffset] = useState(0);

  const [q, setQ] = useState("");
  const [model, setModel] = useState("");
  const [channelId, setChannelId] = useState("");
  const [keyId, setKeyId] = useState("");
  const [provider, setProvider] = useState("");
  const [apiFilter, setApiFilter] = useState("");
  const [outcome, setOutcome] = useState("");
  const [statusCode, setStatusCode] = useState("");
  const [fromInput, setFromInput] = useState("");
  const [toInput, setToInput] = useState("");

  const [applied, setApplied] = useState<Record<string, string | number | undefined>>({});

  const channels = useResource<Channel[]>("/channels");
  const routes = useResource<ModelRoute[]>("/models");
  const keys = useResource<AccessKey[]>("/keys");
  const requests = useResource<RequestLog[]>(query("/logs", { ...applied, limit: pageSize, offset }));

  const channelNames = new Map((channels.data ?? []).map((c) => [c.id, c.name]));
  const keyNames = new Map((keys.data ?? []).map((k) => [k.id, k.name]));
  const modelOptions = [...new Set(routes.data?.map((r) => r.model) ?? [])].sort();
  const logs = requests.data ?? [];

  function applyFilters(e: React.FormEvent) {
    e.preventDefault();
    const parseDate = (raw: string) => {
      if (!raw) return undefined;
      const ms = Date.parse(raw);
      return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
    };
    setApplied({
      q: q.trim() || undefined,
      model: model.trim() || undefined,
      channel_id: channelId || undefined,
      key_id: keyId || undefined,
      provider: provider || undefined,
      api: apiFilter || undefined,
      outcome: outcome || undefined,
      status: statusCode.trim() || undefined,
      from: parseDate(fromInput),
      to: parseDate(toInput),
    });
    setOffset(0);
  }

  function clearFilters() {
    setQ("");
    setModel("");
    setChannelId("");
    setKeyId("");
    setProvider("");
    setApiFilter("");
    setOutcome("");
    setStatusCode("");
    setFromInput("");
    setToInput("");
    setApplied({});
    setOffset(0);
  }

  return (
    <div className="space-y-4">
      <Panel title="筛选条件" padded>
        <form onSubmit={applyFilters} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <Field label="关键词搜索">
              <Input
                icon={<Search className="h-3.5 w-3.5" />}
                placeholder="请求 ID / 模型 / 上游 ID"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </Field>
            <Field label="公开模型">
              <Input
                list="logs-model-options"
                placeholder="全部模型"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              <datalist id="logs-model-options">
                {modelOptions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </Field>
            <Field label="上游渠道">
              <NativeSelect
                value={channelId}
                onChange={setChannelId}
                placeholder="全部渠道"
                options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
              />
            </Field>
            <Field label="API 密钥">
              <NativeSelect
                value={keyId}
                onChange={setKeyId}
                placeholder="全部密钥"
                options={(keys.data ?? []).map((k) => ({ value: k.id, label: k.name }))}
              />
            </Field>
            <Field label="结果状态">
              <NativeSelect value={outcome} onChange={setOutcome} placeholder="全部结果" options={outcomeOptions} />
            </Field>
            <Field label="提供商">
              <NativeSelect value={provider} onChange={setProvider} placeholder="全部提供商" options={providerOptions} />
            </Field>
            <Field label="接口协议">
              <NativeSelect value={apiFilter} onChange={setApiFilter} placeholder="全部协议" options={apiOptions} />
            </Field>
            <Field label="HTTP 状态码">
              <Input
                placeholder="如 200, 429, 500"
                value={statusCode}
                onChange={(e) => setStatusCode(e.target.value)}
              />
            </Field>
            <Field label="起始时间">
              <Input type="datetime-local" value={fromInput} onChange={(e) => setFromInput(e.target.value)} />
            </Field>
            <Field label="截止时间">
              <Input type="datetime-local" value={toInput} onChange={(e) => setToInput(e.target.value)} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button type="submit" variant="primary" icon={<ListFilter className="h-3.5 w-3.5" />}>
              应用筛选
            </Button>
            <Button variant="outline" icon={<X className="h-3.5 w-3.5" />} onClick={clearFilters}>
              清空
            </Button>
          </div>
        </form>
      </Panel>

      <ErrorBox>{requests.error || channels.error}</ErrorBox>

      <Panel
        title="请求记录"
        detail={logs.length ? `当前页 ${logs.length} 条记录` : undefined}
        action={<Refresh loading={requests.loading} onClick={requests.refresh} />}
      >
        {requests.loading && !requests.data ? (
          <Loading />
        ) : logs.length === 0 ? (
          <Empty title="未找到匹配的请求记录" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">请求 ID / 时间</th>
                  <th className="px-4 py-2.5 text-left font-medium">模型 / 渠道</th>
                  <th className="px-4 py-2.5 text-left font-medium">密钥</th>
                  <th className="px-4 py-2.5 text-left font-medium">结果</th>
                  <th className="px-4 py-2.5 text-right font-medium">Token (缓存)</th>
                  <th className="px-4 py-2.5 text-right font-medium">TTFT / 总耗时</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {logs.map((log) => (
                  <tr key={log.request_id} className="hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-2.5">
                      <div className="mono font-medium text-[var(--text)] truncate max-w-[200px]" title={log.request_id}>
                        {log.request_id}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">{formatDate(log.at)}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <strong className="text-[var(--text)]">{log.model ?? "–"}</strong>
                        <Badge>{log.api === "chat" ? "Chat" : "Resp"}</Badge>
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "无渠道"}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)]">
                      {log.key_id ? keyNames.get(log.key_id) ?? log.key_id : "–"}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <Outcome value={log.outcome} />
                        <span className="text-[11px] text-[var(--text-muted)]">HTTP {log.status}</span>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      <div>{formatNumber(log.usage?.total_tokens)}</div>
                      {typeof log.usage?.cached_tokens === "number" && log.usage.cached_tokens > 0 && (
                        <div className="text-[11px] text-[var(--success)]">
                          命中 {formatNumber(log.usage.cached_tokens)}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-[var(--text-secondary)]">
                      <div>{formatMs(log.ttft_ms)}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">{formatMs(log.elapsed_ms)}</div>
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="xs"
                          icon={<Eye className="h-3.5 w-3.5" />}
                          onClick={() => setSelected(log.request_id)}
                        >
                          详情
                        </Button>
                        <PanelLink href={query("/routing", { request_id: log.request_id })}>回放</PanelLink>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {requests.data && (offset > 0 || logs.length >= pageSize) && (
          <Pagination offset={offset} count={logs.length} limit={pageSize} loading={requests.loading} onChange={setOffset} />
        )}
      </Panel>

      {selected && (
        <LogDetail
          key={selected}
          id={selected}
          channelNames={channelNames}
          keyNames={keyNames}
          onClose={() => {
            setSelected(undefined);
            if (requestId) router.replace("/logs");
          }}
        />
      )}
    </div>
  );
}
