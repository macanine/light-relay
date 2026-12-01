"use client";

import { Activity, CheckCircle2, Clock3, Layers3, Server } from "lucide-react";
import { useState } from "react";
import { useResource } from "../lib/api";
import { apiLabels, formatDate, formatMs, formatNumber, providerLabels, query } from "../lib/types";
import type { Channel, RequestLog, Stats } from "../lib/types";
import { Empty, ErrorBox, Loading, Outcome, Panel, PanelLink, Refresh, Table } from "./ui";

const periods = [{ name: "最近 1 小时", seconds: 3600 }, { name: "最近 24 小时", seconds: 86400 }, { name: "最近 7 天", seconds: 604800 }, { name: "全部时间", seconds: 0 }];

export function Dashboard() {
  const [period, setPeriod] = useState(86400);
  const [asOf, setAsOf] = useState(() => Math.floor(Date.now() / 1000));
  const stats = useResource<Stats>(query("/stats", { from: period ? asOf - period : undefined }));
  const logs = useResource<RequestLog[]>("/logs?limit=6");
  const channels = useResource<Channel[]>("/channels");
  const data = stats.data;
  const names = new Map((channels.data ?? []).map((channel) => [channel.id, channel]));
  const channelTraffic = [...(data?.by_channel ?? [])].sort((a, b) => b.requests - a.requests);
  const modelTraffic = [...(data?.by_model ?? [])].sort((a, b) => b.requests - a.requests);
  const metrics = [
    { name: "请求数", value: formatNumber(data?.requests), icon: Activity, detail: data ? `上游请求尝试 ${formatNumber(data.attempts)} 次` : null },
    { name: "成功率", value: data?.requests ? (data.success / data.requests).toLocaleString("zh-CN", { style: "percent", maximumFractionDigits: 1 }) : "–", icon: CheckCircle2, detail: data ? `失败请求 ${formatNumber(data.failed)} 次` : null },
    { name: "平均首 Token 耗时", value: formatMs(data?.avg_ttft_ms), icon: Clock3, detail: data?.avg_elapsed_ms != null ? `平均总耗时 ${formatMs(data.avg_elapsed_ms)}` : null },
    { name: "Token 总量", value: formatNumber(data?.total_tokens), icon: Layers3, detail: data?.cached_tokens != null ? `上报的缓存 Token 数 ${formatNumber(data.cached_tokens)}` : null },
  ];

  return <div className="stack dashboard">
    <div className="toolbar-actions dashboard-controls">
      <select aria-label="流量统计时间范围" value={period} onChange={(event) => { setPeriod(Number(event.target.value)); setAsOf(Math.floor(Date.now() / 1000)); }}>{periods.map((item) => <option key={item.seconds} value={item.seconds}>{item.name}</option>)}</select>
      <Refresh loading={stats.loading || logs.loading || channels.loading} onClick={() => {
        setAsOf(Math.floor(Date.now() / 1000)); stats.refresh(); logs.refresh(); channels.refresh();
      }} />
    </div>
    <ErrorBox>{stats.error || channels.error}</ErrorBox>
    <div className="metric-grid">
      {metrics.map(({ name, value, icon: Icon, detail }) => <section className="metric" key={name}><div className="metric-heading"><h2>{name}</h2><Icon /></div><div className="metric-value">{value}</div>{detail && <div className="metric-detail">{detail}</div>}</section>)}
    </div>
    <div className="dashboard-grid">
      <Panel title="渠道请求占比" action={<PanelLink href="/channels">查看渠道</PanelLink>}>
        {!data && stats.loading ? <Loading /> : channelTraffic.length ? <ul className="distribution-list">
          {channelTraffic.map((entry) => {
            const channel = entry.channel_id ? names.get(entry.channel_id) : undefined;
            const share = data?.requests ? entry.requests / data.requests : 0;
            const percent = share.toLocaleString("zh-CN", { style: "percent", maximumFractionDigits: 1 });
            return <li key={entry.channel_id ?? "unassigned"}>
              <div className="distribution-label"><span className="with-icon"><Server /><strong>{channel?.name ?? entry.channel_id ?? "无渠道"}</strong></span><span>{formatNumber(entry.requests)} <small>{percent}</small></span></div>
              <div role="meter" aria-label={`${channel?.name ?? entry.channel_id ?? "无渠道"}的请求占比`} aria-valuenow={share * 100} aria-valuemin={0} aria-valuemax={100} aria-valuetext={percent} className="distribution-track"><span style={{ width: percent }} /></div>
            </li>;
          })}
        </ul> : !stats.error && <Empty title="暂无渠道流量" />}
      </Panel>
      <Panel title="模型活动" action={<PanelLink href="/models">查看模型</PanelLink>}>
        {!data && stats.loading ? <Loading /> : modelTraffic.length ? <Table columns={["模型", "请求数", "平均首 Token 耗时"]} label="模型活动">
          {modelTraffic.map((entry) => <tr key={entry.model ?? "unassigned"}><td><strong>{entry.model ?? "无模型"}</strong></td><td>{formatNumber(entry.requests)}</td><td>{formatMs(entry.avg_ttft_ms)}</td></tr>)}
        </Table> : !stats.error && <Empty title="暂无模型流量" />}
      </Panel>
    </div>
    <Panel title="最近请求（全部时间）" action={<PanelLink href="/logs">查看日志</PanelLink>}>
      <ErrorBox>{logs.error}</ErrorBox>
      {!logs.data && logs.loading ? <Loading /> : logs.data?.length ? <Table columns={["请求", "模型", "渠道", "结果", "总耗时", ""]} label="最近请求">
        {logs.data.map((log) => {
          const channel = log.channel_id ? names.get(log.channel_id) : undefined;
          return <tr key={log.request_id}>
            <td><strong className="mono truncate" title={log.request_id}>{log.request_id}</strong><small className="cell-note">{formatDate(log.at)}</small></td>
            <td>{log.model ?? "–"}<small className="cell-note">{apiLabels[log.api] ?? log.api}</small></td>
            <td>{channel?.name ?? log.channel_id ?? "–"}<small className="cell-note">{channel ? providerLabels[channel.provider] : log.provider ? providerLabels[log.provider] : null}</small></td>
            <td><Outcome value={log.outcome} /></td><td>{formatMs(log.elapsed_ms)}</td>
            <td><PanelLink href={query("/logs", { request_id: log.request_id })}>查看</PanelLink></td>
          </tr>;
        })}
      </Table> : !logs.error && <Empty title="暂无请求记录" />}
    </Panel>
  </div>;
}
