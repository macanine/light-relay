"use client";

import { ArrowRightLeft, Link2, Plus } from "lucide-react";
import { useState } from "react";
import { useApi, useResource } from "../lib/api";
import { formatDate, query } from "../lib/types";
import type { AccessKey, Channel, RouteEvent } from "../lib/types";
import { Button, Details, Dialog, Empty, ErrorBox, Field, FormActions, Loading, Notice, Pagination, Panel, PanelLink, Refresh, Table, useAction } from "./ui";

interface SessionRow { session_id: string; expires_at: number; channel_id: string; generation: string; version: number; }
const resourceKinds = {
  response: "响应",
  conversation: "对话",
  file: "文件",
  container: "容器",
  vector_store: "向量存储",
  prompt: "提示词",
  item: "条目",
  audio: "音频",
};
const pageSize = 30;

function BindingEditor({ channels, onClose, onSaved }: { channels: Channel[]; onClose: () => void; onSaved: (message: string) => void }) {
  const api = useApi();
  const keys = useResource<AccessKey[]>("/keys");
  const action = useAction();
  return <Dialog title="登记资源绑定" onClose={onClose}>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const ttl = form.get("ttl_secs");
      const body = { key_id: form.get("key_id"), channel_id: form.get("channel_id"), kind: form.get("kind"), raw_id: String(form.get("raw_id")).trim(), ttl_secs: ttl ? Number(ttl) : undefined };
      void action.run(async () => {
        const result = await api<{ channel_id: string; expires_at: number }>("/resource-bindings", { method: "POST", body });
        onSaved(`资源绑定已登记，有效期至 ${formatDate(result.expires_at)}。`);
      });
    }}>
      <div className="form-grid">
        <Field label="网关 API 密钥"><select name="key_id" required defaultValue=""><option value="">请选择密钥</option>{keys.data?.map((key) => <option key={key.id} value={key.id}>{key.name}</option>)}</select></Field>
        <Field label="所属渠道"><select name="channel_id" required defaultValue=""><option value="">请选择渠道</option>{channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}</option>)}</select></Field>
        <Field label="资源类型"><select name="kind">{Object.entries(resourceKinds).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}</select></Field>
        <Field label="有效期（秒）" hint="默认为 30 天。"><input name="ttl_secs" type="number" min={1} max={2147483647} /></Field>
      </div>
      <Field label="上游资源 ID"><input name="raw_id" required autoComplete="off" /></Field>
      <ErrorBox>{keys.error || action.error}</ErrorBox>
      {keys.data && !keys.data.length && <PanelLink href="/keys">签发网关 API 密钥</PanelLink>}
      <FormActions><Button onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={action.busy || !keys.data?.length || !channels.length}><Link2 />{action.busy ? "正在登记…" : "登记绑定"}</Button></FormActions>
    </form>
  </Dialog>;
}

function Migrations({ session, names, onClose }: { session: SessionRow; names: Map<string, string>; onClose: () => void }) {
  const [offset, setOffset] = useState(0);
  const migrations = useResource<RouteEvent[]>(query("/sessions/" + encodeURIComponent(session.session_id) + "/migrations", { limit: pageSize, offset }));
  return <Dialog title="会话迁移记录" detail={session.session_id} onClose={onClose}>
    <ErrorBox>{migrations.error}</ErrorBox>{migrations.loading && <Loading />}
    {migrations.data?.length ? <ul className="history-list">{[...migrations.data].reverse().map((event) => {
      const from = event.detail && typeof event.detail === "object" && "from" in event.detail ? event.detail.from : null;
      return <li key={event.seq}><strong>{typeof from === "string" ? names.get(from) ?? from : "原渠道"} → {event.channel_id ? names.get(event.channel_id) ?? event.channel_id : "–"}</strong><small>{formatDate(event.at)}</small><Details value={event.detail} title="迁移详情" /><PanelLink href={query("/routing", { request_id: event.request_id })}>回放路由</PanelLink></li>;
    })}</ul> : migrations.data && <Empty title="暂无迁移记录" />}
    {migrations.data && (offset > 0 || migrations.data.length >= pageSize) && <Pagination offset={offset} count={migrations.data.length} limit={pageSize} loading={migrations.loading} onChange={setOffset} />}
    <FormActions><Button onClick={onClose}>关闭</Button><Refresh loading={migrations.loading} onClick={migrations.refresh} /></FormActions>
  </Dialog>;
}

export function Sessions() {
  const channels = useResource<Channel[]>("/channels");
  const [offset, setOffset] = useState(0);
  const [channelId, setChannelId] = useState("");
  const [selected, setSelected] = useState<SessionRow>();
  const [binding, setBinding] = useState(false);
  const [notice, setNotice] = useState("");
  const sessions = useResource<SessionRow[]>(query("/sessions", { channel_id: channelId, offset, limit: pageSize }));
  const names = new Map((channels.data ?? []).map((channel) => [channel.id, channel.name]));

  return <div className="stack">
    <div className="page-toolbar"><select aria-label="按渠道筛选会话" value={channelId} onChange={(event) => { setChannelId(event.target.value); setOffset(0); }}><option value="">所有渠道</option>{channels.data?.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}</option>)}</select>
      <div className="toolbar-actions"><Refresh loading={channels.loading || sessions.loading} onClick={() => { channels.refresh(); sessions.refresh(); }} /><Button variant="primary" onClick={() => setBinding(true)} disabled={!channels.data?.length}><Plus />登记绑定</Button></div></div>
    <ErrorBox>{sessions.error || channels.error}</ErrorBox><Notice>{notice}</Notice>
    <Panel title="活跃会话">
      {!sessions.data && sessions.loading ? <Loading /> : sessions.data?.length ? <Table columns={["会话", "渠道", "版本", "到期时间", ""]} label="活跃会话">
        {sessions.data.map((session) => <tr key={session.session_id}>
          <td><strong className="mono truncate" title={session.session_id}>{session.session_id}</strong></td>
          <td>{names.get(session.channel_id) ?? session.channel_id}</td><td>{session.version}</td><td>{formatDate(session.expires_at)}</td>
          <td><div className="row-actions"><Button variant="ghost" onClick={() => setSelected(session)}><ArrowRightLeft />迁移记录</Button></div></td>
        </tr>)}
      </Table> : !sessions.error && <Empty title="暂无活跃会话" />}
      {sessions.data && (offset > 0 || sessions.data.length >= pageSize) && <Pagination offset={offset} count={sessions.data.length} limit={pageSize} loading={sessions.loading} onChange={setOffset} />}
    </Panel>
    {selected && <Migrations session={selected} names={names} onClose={() => setSelected(undefined)} />}
    {binding && <BindingEditor channels={channels.data ?? []} onClose={() => setBinding(false)} onSaved={(message) => { setBinding(false); setNotice(message); }} />}
  </div>;
}
