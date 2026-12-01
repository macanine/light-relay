"use client";

import { GitBranch, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useApi, useResource } from "../lib/api";
import { apiLabels, catalogModels, providerLabels } from "../lib/types";
import type { Api, Channel, ModelRoute } from "../lib/types";
import { Badge, Button, DeleteDialog, Dialog, Empty, Enabled, ErrorBox, Field, FormActions, Loading, ModelInput, Notice, Panel, PanelLink, Refresh, Table, Toggle, useAction } from "./ui";

export type ModelSeed = { channel: string; upstream: string };

function RouteEditor({ route, channels, seed, onClose, onSaved }: { route?: ModelRoute; channels: Channel[]; seed?: ModelSeed; onClose: () => void; onSaved: () => void }) {
  const api = useApi();
  const action = useAction();
  const [channelId, setChannel] = useState(route?.channel_id ?? seed?.channel ?? channels[0]?.id ?? "");
  const [model, setModel] = useState(route?.upstream_model ?? seed?.upstream ?? "");
  const [enabled, setEnabled] = useState(route?.enabled ?? true);
  const channel = channels.find((candidate) => candidate.id === channelId);
  return <Dialog title={route ? "编辑模型路由" : "添加模型路由"} onClose={onClose}>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const apis = fields.getAll("apis") as Api[];
      const priority = fields.get("priority");
      const weight = fields.get("weight");
      void action.run(async () => {
        if (!apis.length) throw new Error("请至少选择一个 API。");
        await api(route ? "/models/" + encodeURIComponent(route.id) : "/models", {
          method: route ? "PUT" : "POST", body: {
            model: String(fields.get("model")).trim(), upstream_model: model.trim(), channel_id: channelId,
            apis, enabled, priority: priority ? Number(priority) : null, weight: weight ? Number(weight) : null,
          },
        });
        onSaved();
      });
    }}>
      <Field label="公开模型名称"><input name="model" defaultValue={route?.model ?? seed?.upstream} required placeholder="例如 gateway-chat" /></Field>
      <Field label="上游渠道"><select value={channelId} required onChange={(event) => setChannel(event.target.value)}>
        {!channel && <option value="">请选择渠道</option>}
        {channels.map((item) => <option key={item.id} value={item.id}>{item.name} · {providerLabels[item.provider]}</option>)}
      </select></Field>
      <Field label="上游模型"><ModelInput value={model} onChange={setModel} choices={catalogModels(channel?.catalog ?? [])} required /></Field>
      <fieldset className="check-group"><legend>支持的 API</legend>{(Object.entries(apiLabels) as [Api, string][]).map(([id, text]) => <label key={id}><input type="checkbox" name="apis" value={id} defaultChecked={route?.apis.includes(id) ?? id === "chat"} />{text}</label>)}</fieldset>
      <div className="form-grid">
        <Field label="优先级覆盖值"><input name="priority" type="number" defaultValue={route?.priority ?? ""} placeholder="沿用渠道设置" /></Field>
        <Field label="权重覆盖值"><input name="weight" type="number" min={1} defaultValue={route?.weight ?? ""} placeholder="沿用渠道设置" /></Field>
      </div>
      <Toggle label="启用" checked={enabled} onChange={setEnabled} />
      <ErrorBox>{action.error}</ErrorBox>
      <FormActions><Button onClick={onClose}>取消</Button><Button variant="primary" type="submit" disabled={action.busy || !channels.length}>{action.busy ? "正在保存…" : "保存模型路由"}</Button></FormActions>
    </form>
  </Dialog>;
}

export function Models({ seed }: { seed?: ModelSeed }) {
  const router = useRouter();
  const api = useApi();
  const routes = useResource<ModelRoute[]>("/models");
  const channels = useResource<Channel[]>("/channels");
  const [search, setSearch] = useState("");
  const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "edit" | "delete"; route: ModelRoute } | undefined>(seed ? { kind: "create" } : undefined);
  const [notice, setNotice] = useState("");
  const names = new Map((channels.data ?? []).map((channel) => [channel.id, channel.name]));
  const term = search.trim().toLowerCase();
  const data = routes.data ?? [];
  const matches = data.filter((route) => [route.model, route.upstream_model, names.get(route.channel_id) ?? route.channel_id].some((item) => item.toLowerCase().includes(term)));
  function close() {
    setDialog(undefined);
    if (seed) router.replace("/models");
  }

  return <div className="stack">
    <div className="page-toolbar"><input className="search" type="search" aria-label="筛选模型路由" placeholder="筛选模型路由…" value={search} onChange={(event) => setSearch(event.target.value)} /><div className="toolbar-actions"><Refresh loading={routes.loading || channels.loading} onClick={() => { routes.refresh(); channels.refresh(); }} /><Button variant="primary" disabled={!channels.data?.length} onClick={() => setDialog({ kind: "create" })}><Plus />添加路由</Button></div></div>
    <ErrorBox>{routes.error || channels.error}</ErrorBox><Notice>{notice}</Notice>
    <Panel title="模型路由" detail={`${new Set(data.map((route) => route.model)).size} 个公开模型 · ${data.length} 条路由`}>
      {!routes.data && routes.loading ? <Loading /> : matches.length ? <Table columns={["公开模型", "上游", "API", "优先级 / 权重", "状态", ""]} label="模型路由">
        {matches.map((route) => <tr key={route.id}>
          <td><strong className="with-icon"><GitBranch /><span>{route.model}</span></strong></td>
          <td><strong>{route.upstream_model}</strong><small className="cell-note">{names.get(route.channel_id) ?? route.channel_id}</small></td>
          <td><div className="badge-list">{route.apis.map((id) => <Badge key={id}>{apiLabels[id]}</Badge>)}</div></td>
          <td>{route.priority ?? "继承"} / {route.weight ?? "继承"}</td><td><Enabled enabled={route.enabled} /></td>
          <td><div className="row-actions">
            <Button variant="ghost" className="icon-button" aria-label={`编辑 ${route.model} 的路由`} onClick={() => setDialog({ kind: "edit", route })}><Pencil /></Button>
            <Button variant="ghost" className="icon-button" aria-label={`删除 ${route.model} 的路由`} onClick={() => setDialog({ kind: "delete", route })}><Trash2 /></Button>
          </div></td>
        </tr>)}
      </Table> : !routes.error && <Empty title={data.length ? "没有匹配的模型路由" : "尚未配置模型路由"} action={!data.length && !channels.data?.length && <PanelLink href="/channels">配置渠道</PanelLink>} />}
    </Panel>
    {(dialog?.kind === "create" || dialog?.kind === "edit") && channels.data && <RouteEditor route={dialog.kind === "edit" ? dialog.route : undefined} channels={channels.data} seed={seed} onClose={close} onSaved={() => { close(); routes.refresh(); setNotice("模型路由已保存。"); }} />}
    {dialog?.kind === "delete" && <DeleteDialog item={`${dialog.route.model} 的路由`} onClose={close} remove={async () => {
      await api("/models/" + encodeURIComponent(dialog.route.id), { method: "DELETE" }); close(); routes.refresh(); setNotice("模型路由已删除。");
    }} />}
  </div>;
}
