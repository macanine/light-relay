"use client";

import { Copy, Eye, KeyRound, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useApi, useResource } from "../lib/api";
import { formatDate, formatNumber } from "../lib/types";
import type { AccessKey, Data, ModelRoute } from "../lib/types";
import { Badge, Button, DeleteDialog, Details, Dialog, Empty, Enabled, ErrorBox, Field, FormActions, Loading, ModelInput, Notice, Panel, Refresh, Table, Toggle, useAction } from "./ui";

function KeyEditor({ item, onClose, onSaved }: { item?: AccessKey; onClose: () => void; onSaved: (key?: string) => void }) {
  const api = useApi();
  const action = useAction();
  const routes = useResource<ModelRoute[]>("/models");
  const [model, setModel] = useState("");
  const [models, setModels] = useState(item?.models ?? []);
  const [enabled, setEnabled] = useState(item?.enabled ?? true);
  const choices = [...new Set(routes.data?.map((route) => route.model) ?? [])].filter((name) => !models.includes(name)).sort();
  return <Dialog title={item ? "编辑 API 密钥" : "签发 API 密钥"} onClose={onClose}>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void action.run(async () => {
        const extra = model.trim();
        const allowed = extra && !models.includes(extra) ? [...models, extra] : models;
        const result = await api<AccessKey>(item ? "/keys/" + encodeURIComponent(item.id) : "/keys", {
          method: item ? "PUT" : "POST", body: { name: String(fields.get("name")).trim(), enabled, models: allowed },
        });
        onSaved(result?.key);
      });
    }}>
      <Field label="名称"><input name="name" required defaultValue={item?.name} placeholder="例如生产环境代理" /></Field>
      <div className="stack compact-stack">
        <Field label="允许访问的模型" hint="留空可访问所有公开模型。"><ModelInput value={model} onChange={setModel} choices={choices} /></Field>
        <div className="badge-list">
          {models.map((name) => <Button key={name} className="chip" aria-label={`移除 ${name}`} onClick={() => setModels(models.filter((value) => value !== name))}>{name} ×</Button>)}
          {model.trim() && !models.includes(model.trim()) && <Button variant="ghost" onClick={() => { setModels([...models, model.trim()]); setModel(""); }}><Plus />添加模型</Button>}
        </div>
      </div>
      <Toggle label="启用" checked={enabled} onChange={setEnabled} />
      <ErrorBox>{action.error}</ErrorBox>
      <FormActions><Button onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={action.busy}>{action.busy ? (item ? "正在保存…" : "正在签发…") : item ? "保存密钥" : "签发密钥"}</Button></FormActions>
    </form>
  </Dialog>;
}

function SecretDialog({ secret, onClose }: { secret: string; onClose: () => void }) {
  const action = useAction();
  const [copied, setCopied] = useState(false);
  return <Dialog title="API 密钥已签发" detail="请立即复制此密钥。网关只会显示一次。" onClose={onClose}>
    <div className="stack"><Field label="API 密钥"><input readOnly value={secret} className="mono" onFocus={(event) => event.currentTarget.select()} /></Field><ErrorBox>{action.error}</ErrorBox><Notice>{copied ? "密钥已复制到剪贴板。" : undefined}</Notice></div>
    <FormActions><Button onClick={onClose}>完成</Button><Button variant="primary" onClick={() => void action.run(async () => {
      if (!navigator.clipboard) throw new Error("请在文本框中选中并复制密钥。");
      await navigator.clipboard.writeText(secret); setCopied(true);
    })}><Copy />复制密钥</Button></FormActions>
  </Dialog>;
}

function KeyUsage({ item, onClose }: { item: AccessKey; onClose: () => void }) {
  const usage = useResource<Data>("/keys/" + encodeURIComponent(item.id) + "/usage");
  return <Dialog title={`${item.name} 的用量`} onClose={onClose}>
    <ErrorBox>{usage.error}</ErrorBox>{usage.loading && <Loading />}
    {usage.data && <div className="stack">
      <dl className="data-grid">
        <div><dt>请求数</dt><dd>{formatNumber(usage.data.requests)}</dd></div><div><dt>成功请求数</dt><dd>{formatNumber(usage.data.success)}</dd></div>
        <div><dt>令牌总数</dt><dd>{formatNumber(usage.data.total_tokens)}</dd></div><div><dt>上次使用时间</dt><dd>{formatDate(usage.data.last_used_at)}</dd></div>
      </dl>
      <Details value={usage.data} title="完整用量数据" />
    </div>}
    <FormActions><Button onClick={onClose}>关闭</Button><Refresh loading={usage.loading} onClick={usage.refresh} /></FormActions>
  </Dialog>;
}

export function Keys() {
  const api = useApi();
  const keys = useResource<AccessKey[]>("/keys");
  const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "edit" | "usage" | "delete"; item: AccessKey }>();
  const [secret, setSecret] = useState("");
  const [notice, setNotice] = useState("");
  const close = () => setDialog(undefined);
  return <div className="stack">
    <div className="page-toolbar toolbar-end"><Refresh loading={keys.loading} onClick={keys.refresh} /><Button variant="primary" onClick={() => setDialog({ kind: "create" })}><Plus />签发密钥</Button></div>
    <ErrorBox>{keys.error}</ErrorBox><Notice>{notice}</Notice>
    <Panel title="网关 API 密钥" detail={`已签发 ${keys.data?.length ?? 0} 个密钥`}>
      {!keys.data && keys.loading ? <Loading /> : keys.data?.length ? <Table columns={["名称", "可访问的模型", "创建时间", "状态", ""]} label="API 密钥">
        {keys.data.map((item) => <tr key={item.id}>
          <td><strong className="with-icon"><KeyRound />{item.name}</strong><small className="cell-note mono">{item.id}</small></td>
          <td><div className="badge-list">{item.models.length ? item.models.map((model) => <Badge key={model}>{model}</Badge>) : <span className="muted">所有模型</span>}</div></td>
          <td>{formatDate(item.created_at)}</td><td><Enabled enabled={item.enabled} /></td>
          <td><div className="row-actions">
            <Button variant="ghost" onClick={() => setDialog({ kind: "usage", item })}><Eye />用量</Button>
            <Button variant="ghost" className="icon-button" aria-label={`编辑 ${item.name}`} onClick={() => setDialog({ kind: "edit", item })}><Pencil /></Button>
            <Button variant="ghost" className="icon-button" aria-label={`删除 ${item.name}`} onClick={() => setDialog({ kind: "delete", item })}><Trash2 /></Button>
          </div></td>
        </tr>)}
      </Table> : !keys.error && <Empty title="尚未签发 API 密钥" />}
    </Panel>
    {(dialog?.kind === "create" || dialog?.kind === "edit") && <KeyEditor item={dialog.kind === "edit" ? dialog.item : undefined} onClose={close} onSaved={(value) => {
      close(); keys.refresh(); if (value) setSecret(value); else setNotice("API 密钥已保存。");
    }} />}
    {dialog?.kind === "usage" && <KeyUsage item={dialog.item} onClose={close} />}
    {dialog?.kind === "delete" && <DeleteDialog item={dialog.item.name} onClose={close} remove={async () => {
      await api("/keys/" + encodeURIComponent(dialog.item.id), { method: "DELETE" }); close(); keys.refresh(); setNotice("API 密钥已删除。");
    }} />}
    {secret && <SecretDialog secret={secret} onClose={() => setSecret("")} />}
  </div>;
}
