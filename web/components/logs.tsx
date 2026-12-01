"use client";

import { ArrowUpRight, Eye, ListFilter } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useResource } from "../lib/api";
import { apiLabels, formatDate, formatMs, formatNumber, outcomeLabel, query } from "../lib/types";
import type { Channel, RequestLog } from "../lib/types";
import { Badge, Button, Details, Dialog, Empty, ErrorBox, Field, FormActions, Loading, Outcome, Pagination, Panel, PanelLink, Refresh, Table } from "./ui";

const pageSize = 30;

function LogDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const entry = useResource<RequestLog>("/logs/" + encodeURIComponent(id));
  const log = entry.data;
  return <Dialog title="请求详情" detail={id} onClose={onClose}>
    <ErrorBox>{entry.error}</ErrorBox>{entry.loading && <Loading />}
    {log && <div className="stack">
      <div className="badge-list"><Outcome value={log.outcome} /><Badge>HTTP {log.status}</Badge><Badge>{apiLabels[log.api] ?? log.api}</Badge></div>
      <dl className="data-grid">
        <div><dt>记录时间</dt><dd>{formatDate(log.at)}</dd></div><div><dt>模型</dt><dd>{log.model ?? "–"}</dd></div>
        <div><dt>上游模型</dt><dd>{log.upstream_model ?? "–"}</dd></div><div><dt>渠道 ID</dt><dd>{log.channel_id ?? "–"}</dd></div>
        <div><dt>首 Token 耗时</dt><dd>{formatMs(log.ttft_ms)}</dd></div><div><dt>总耗时</dt><dd>{formatMs(log.elapsed_ms)}</dd></div>
        <div><dt>重试次数</dt><dd>{formatNumber(log.retries)}</dd></div><div><dt>前缀深度</dt><dd>{formatNumber(log.prefix_depth)}</dd></div>
      </dl>
      {log.error != null && <ErrorBox>{typeof log.error === "string" ? log.error : JSON.stringify(log.error)}</ErrorBox>}
      {log.attempts?.length ? <Details value={log.attempts} title="上游请求尝试" /> : null}
      {log.usage && <Details value={log.usage} title="Token 用量" />}
      <Details value={log} title="记录字段" />
    </div>}
    <FormActions><Button onClick={onClose}>关闭</Button><PanelLink href={query("/routing", { request_id: id })}>回放路由</PanelLink></FormActions>
  </Dialog>;
}

export function Logs({ requestId }: { requestId?: string }) {
  const router = useRouter();
  const [selected, setSelected] = useState(requestId);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState<Record<string, string | number | undefined>>({});
  const channels = useResource<Channel[]>("/channels");
  const requests = useResource<RequestLog[]>(query("/logs", { ...filters, limit: pageSize, offset }));
  const names = new Map((channels.data ?? []).map((channel) => [channel.id, channel.name]));
  const logs = requests.data ?? [];

  return <div className="stack">
    <Panel title="筛选条件" className="filter-panel">
      <form className="panel-body stack compact-stack" onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const values: Record<string, string | number | undefined> = Object.fromEntries([...fields].map(([key, value]) => [key, String(value).trim()]));
        for (const field of ["from", "to"]) if (values[field]) values[field] = Math.floor(new Date(String(values[field])).getTime() / 1000);
        setFilters(values); setOffset(0);
      }} onReset={() => { setFilters({}); setOffset(0); }}>
        <div className="filter-grid">
          <Field label="请求 ID"><input name="request_id" placeholder="输入完整请求 ID" /></Field>
          <Field label="模型"><input name="model" placeholder="输入完整的公开模型名称" /></Field>
          <Field label="渠道"><select name="channel_id"><option value="">全部渠道</option>{channels.data?.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}</option>)}</select></Field>
          <Field label="结果"><select name="outcome"><option value="">全部结果</option>{["success", "failed", "incomplete", "cancelled"].map((outcome) => <option key={outcome} value={outcome}>{outcomeLabel(outcome)}</option>)}</select></Field>
          <Field label="起始时间"><input name="from" type="datetime-local" /></Field><Field label="截止时间"><input name="to" type="datetime-local" /></Field>
        </div>
        <div className="toolbar-actions"><Button type="submit" variant="primary"><ListFilter />应用筛选</Button><Button type="reset">清空</Button></div>
      </form>
    </Panel>
    <ErrorBox>{requests.error || channels.error}</ErrorBox>
    <Panel title="请求记录" action={<Refresh loading={requests.loading} onClick={requests.refresh} />}>
      {!requests.data && requests.loading ? <Loading /> : logs.length ? <Table columns={["请求", "模型 / 渠道", "结果", "首 Token 耗时", "总耗时", ""]} label="请求记录">
        {logs.map((log) => <tr key={log.request_id}>
          <td><strong className="mono truncate" title={log.request_id}>{log.request_id}</strong><small className="cell-note">{formatDate(log.at)}</small></td>
          <td><strong>{log.model ?? "–"}</strong><small className="cell-note">{log.channel_id ? names.get(log.channel_id) ?? log.channel_id : "无渠道"}</small></td>
          <td><Outcome value={log.outcome} /><small className="cell-note">HTTP {log.status}</small></td><td>{formatMs(log.ttft_ms)}</td><td>{formatMs(log.elapsed_ms)}</td>
          <td><div className="row-actions"><Button variant="ghost" onClick={() => setSelected(log.request_id)}><Eye />查看</Button><PanelLink href={query("/routing", { request_id: log.request_id })}>{"回放"}<span className="sr-only">此请求的路由</span></PanelLink></div></td>
        </tr>)}
      </Table> : !requests.error && <Empty title="未找到请求" />}
      {requests.data && (offset > 0 || logs.length >= pageSize) && <Pagination offset={offset} count={logs.length} limit={pageSize} loading={requests.loading} onChange={setOffset} />}
    </Panel>
    {selected && <LogDetail key={selected} id={selected} onClose={() => { setSelected(undefined); if (requestId) router.replace("/logs"); }} />}
  </div>;
}
