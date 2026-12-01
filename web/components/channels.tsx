"use client";

import { Activity, BookOpen, CircleGauge, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useApi, useResource } from "../lib/api";
import { catalogModels, formatDate, formatMs, formatNumber, label, providerLabels, query } from "../lib/types";
import type { Channel, Data, Provider } from "../lib/types";
import { Badge, Button, DeleteDialog, Details, Dialog, Empty, Enabled, ErrorBox, Field, FormActions, Loading, ModelInput, Notice, Panel, PanelLink, Refresh, Table, Toggle, useAction } from "./ui";

const providerUrls: Record<Provider, string> = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  opencode_go: "https://opencode.ai/inference/go",
};

type ProbeCheck = { ok?: boolean; supported?: boolean; status?: number; elapsed_ms?: number; first_payload_ms?: number; count?: number; error?: string };
type ProbeReport = {
  model_listing?: ProbeCheck;
  usage_limit?: ProbeCheck;
  chat?: { non_stream?: ProbeCheck; stream?: ProbeCheck };
  responses?: { non_stream?: ProbeCheck; stream?: ProbeCheck };
};

function ProbeResults({ result }: { result: ProbeReport }) {
  const checks = [
    ["模型列表", result.model_listing], ["账号用量限制", result.usage_limit],
    ["Chat", result.chat?.non_stream], ["Chat 流式响应", result.chat?.stream],
    ["Responses", result.responses?.non_stream], ["Responses 流式响应", result.responses?.stream],
  ] as const;
  return <div className="stack compact-stack">
    <ul className="diagnostic-list" aria-label="诊断检查">{checks.flatMap(([name, check]) => check ? [<li key={name}>
      <div><strong>{name}</strong>{check.error && <small>{check.error}</small>}</div>
      <div className="badge-list">
        {check.count != null && <Badge>{formatNumber(check.count)} 个模型</Badge>}
        {check.status != null && <Badge>HTTP {check.status}</Badge>}
        {check.elapsed_ms != null && <Badge>{formatMs(check.elapsed_ms)}</Badge>}
        {check.first_payload_ms != null && <Badge>首批数据耗时 {formatMs(check.first_payload_ms)}</Badge>}
        <Badge tone={check.supported === false ? "neutral" : check.ok ? "good" : "bad"}>{check.supported === false ? "不支持" : check.ok ? "通过" : "失败"}</Badge>
      </div>
    </li>] : [])}</ul>
    <Details value={result} title="完整诊断结果" />
  </div>;
}

function ChannelEditor({ channel, onClose, onSaved }: { channel?: Channel; onClose: () => void; onSaved: () => void }) {
  const api = useApi();
  const save = useAction();
  const test = useAction();
  const [provider, setProvider] = useState<Provider>(channel?.provider ?? "openai");
  const [baseUrl, setBaseUrl] = useState(channel?.base_url ?? providerUrls.openai);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [model, setModel] = useState("");
  const [result, setResult] = useState<ProbeReport>();
  const formRef = useRef<HTMLFormElement>(null);

  function submit(form: HTMLFormElement, testing: boolean) {
    const fields = new FormData(form);
    const key = String(fields.get("key") ?? "").trim();
    const body = {
      name: String(fields.get("name")).trim(), provider, base_url: baseUrl.trim(), key: key || undefined, enabled,
      priority: Number(fields.get("priority")), weight: Number(fields.get("weight")),
      max_concurrency: Number(fields.get("max_concurrency")), timeout_ms: Number(fields.get("timeout_ms")),
      connect_timeout_ms: Number(fields.get("connect_timeout_ms")),
    };
    if (testing) {
      setResult(undefined);
      void test.run(async () => {
        setResult(await api<ProbeReport>("/channel-tests", { method: "POST", body: { channel: body, model: model.trim() || undefined } }));
      });
      return;
    }
    void save.run(async () => {
      await api(channel ? "/channels/" + encodeURIComponent(channel.id) : "/channels", { method: channel ? "PUT" : "POST", body });
      onSaved();
    });
  }

  return <Dialog title={channel ? "编辑渠道" : "添加渠道"} onClose={onClose}>
    <form ref={formRef} className="stack" onSubmit={(event) => { event.preventDefault(); submit(event.currentTarget, false); }}>
      <div className="form-grid">
        <Field label="名称"><input name="name" defaultValue={channel?.name} required placeholder="例如 OpenAI 生产环境" /></Field>
        <Field label="提供商"><select value={provider} onChange={(event) => {
          const next = event.target.value as Provider;
          if (baseUrl === providerUrls[provider]) setBaseUrl(providerUrls[next]);
          setProvider(next);
        }}>{Object.entries(providerLabels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select></Field>
      </div>
      <Field label="基础 URL"><input type="url" value={baseUrl} required onChange={(event) => setBaseUrl(event.target.value)} /></Field>
      <Field label="上游 API 密钥" hint={channel?.has_key ? "留空以保留已保存的密钥。如需测试当前表单，请输入密钥。" : undefined}><input name="key" type="password" required={!channel?.has_key} autoComplete="new-password" placeholder={channel?.has_key ? "已配置密钥" : "请输入上游密钥"} /></Field>
      <div className="form-grid">
        <Field label="优先级"><input name="priority" type="number" required defaultValue={channel?.priority ?? 0} /></Field>
        <Field label="权重"><input name="weight" type="number" required min={1} defaultValue={channel?.weight ?? 1} /></Field>
        <Field label="最大并发请求数"><input name="max_concurrency" type="number" required min={1} defaultValue={channel?.max_concurrency ?? 32} /></Field>
        <Field label="请求超时（毫秒）"><input name="timeout_ms" type="number" required min={1} defaultValue={channel?.timeout_ms ?? 180000} /></Field>
        <Field label="连接超时（毫秒）"><input name="connect_timeout_ms" type="number" required min={1} defaultValue={channel?.connect_timeout_ms ?? 5000} /></Field>
        <Field label="诊断模型（可选）"><ModelInput value={model} onChange={setModel} choices={catalogModels(channel?.catalog ?? [])} /></Field>
      </div>
      <Toggle label="启用" checked={enabled} onChange={setEnabled} />
      <ErrorBox>{save.error || test.error}</ErrorBox>
      {result && <ProbeResults result={result} />}
      <FormActions>
        <Button disabled={save.busy || test.busy} onClick={() => { const form = formRef.current; if (form?.reportValidity()) submit(form, true); }}><Activity />{test.busy ? "正在测试…" : "测试当前配置"}</Button>
        <div className="action-spacer" />
        <Button onClick={onClose}>取消</Button><Button variant="primary" type="submit" disabled={save.busy || test.busy}>{save.busy ? "正在保存…" : "保存渠道"}</Button>
      </FormActions>
    </form>
  </Dialog>;
}

function ChannelTest({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const api = useApi();
  const action = useAction();
  const [model, setModel] = useState("");
  const [result, setResult] = useState<ProbeReport>();
  return <Dialog title={`测试 ${channel.name}`} onClose={onClose}>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      setResult(undefined);
      void action.run(async () => setResult(await api<ProbeReport>("/channel-tests", {
        method: "POST", body: { channel_id: channel.id, model: model.trim() || undefined },
      })));
    }}>
      <Field label="模型（可选）"><ModelInput value={model} onChange={setModel} choices={catalogModels(channel.catalog)} /></Field>
      <ErrorBox>{action.error}</ErrorBox>
      {result && <ProbeResults result={result} />}
      <FormActions><Button onClick={onClose}>关闭</Button><Button variant="primary" type="submit" disabled={action.busy}><Activity />{action.busy ? "正在测试…" : "运行测试"}</Button></FormActions>
    </form>
  </Dialog>;
}

function ChannelCatalog({ channel, onClose, onRefresh }: { channel: Channel; onClose: () => void; onRefresh: () => void }) {
  const api = useApi();
  const action = useAction();
  const [search, setSearch] = useState("");
  const [refreshed, setRefreshed] = useState(false);
  const models = catalogModels(channel.catalog);
  const matches = models.filter((model) => model.toLowerCase().includes(search.trim().toLowerCase()));
  return <Dialog title={`${channel.name} 的模型目录`} detail={`已发现 ${models.length} 个模型`} onClose={onClose}>
    <div className="stack">
      <div className="inline-filter"><input type="search" aria-label="筛选已发现的模型" placeholder="筛选模型" value={search} onChange={(event) => setSearch(event.target.value)} /><Button disabled={action.busy} onClick={() => void action.run(async () => {
        setRefreshed(false);
        await api("/channels/" + encodeURIComponent(channel.id) + "/models/refresh", { method: "POST" });
        onRefresh();
        setRefreshed(true);
      })}><RefreshCw className={action.busy ? "spin" : ""} />{action.busy ? "正在查询…" : "刷新目录"}</Button></div>
      <ErrorBox>{action.error}</ErrorBox><Notice>{refreshed ? "模型目录已刷新。" : undefined}</Notice>
      {matches.length ? <ul className="catalog-list">{matches.map((model) => <li key={model}><code>{model}</code><PanelLink href={query("/models", { channel: channel.id, upstream: model })}>添加路由</PanelLink></li>)}</ul> : <Empty title={models.length ? "没有匹配的模型" : "尚未发现模型"} />}
    </div>
  </Dialog>;
}

function ChannelUsage({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const resource = useResource<Data & { usage?: Record<string, { status?: string; percent?: number; resetsAt?: number | string }> }>("/channels/" + encodeURIComponent(channel.id) + "/usage-limit");
  return <Dialog title={`${channel.name} 的用量限制`} onClose={onClose}>
    <ErrorBox>{resource.error}</ErrorBox>{resource.loading && <Loading />}
    {resource.data && <div className="stack">
      {resource.data.usage && <dl className="data-grid">{Object.entries(resource.data.usage).map(([period, window]) => <div key={period}>
        <dt>{period === "rolling" ? "滚动窗口" : label(period)}</dt><dd>{typeof window.percent === "number" ? formatNumber(window.percent) + "%" : window.status === "ok" ? "正常" : window.status ?? "–"}</dd>
        {window.resetsAt != null && <small className="muted">重置时间 {formatDate(window.resetsAt)}</small>}
      </div>)}</dl>}
      <Details value={resource.data} title="上游账号用量限制详情" />
    </div>}
    <FormActions><Button onClick={onClose}>关闭</Button><Refresh loading={resource.loading} onClick={resource.refresh} /></FormActions>
  </Dialog>;
}

type ChannelDialog = { kind: "create" } | { kind: "edit" | "delete" | "catalog" | "test" | "usage"; id: string };

export function Channels() {
  const api = useApi();
  const resource = useResource<Channel[]>("/channels");
  const [dialog, setDialog] = useState<ChannelDialog>();
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const channels = resource.data ?? [];
  const term = search.trim().toLowerCase();
  const filtered = channels.filter((channel) => [channel.name, providerLabels[channel.provider], channel.base_url].some((field) => field.toLowerCase().includes(term)));
  const selected = dialog && "id" in dialog ? channels.find((channel) => channel.id === dialog.id) : undefined;
  const close = () => setDialog(undefined);
  const add = () => setDialog({ kind: "create" });

  return <div className="stack">
    <div className="page-toolbar"><input className="search" type="search" aria-label="筛选渠道" placeholder="筛选渠道…" value={search} onChange={(event) => setSearch(event.target.value)} /><div className="toolbar-actions"><Refresh loading={resource.loading} onClick={resource.refresh} /><Button variant="primary" onClick={add}><Plus />添加渠道</Button></div></div>
    <ErrorBox>{resource.error}</ErrorBox><Notice>{notice}</Notice>
    <Panel title="上游渠道" detail={`已配置 ${channels.length} 个 · 已启用 ${channels.filter((channel) => channel.enabled).length} 个`}>
      {!resource.data && resource.loading ? <Loading /> : filtered.length ? <Table columns={["渠道", "提供商", "路由", "模型目录", "状态", ""]} label="上游渠道">
        {filtered.map((channel) => <tr key={channel.id}>
          <td><strong>{channel.name}</strong><small className="cell-note truncate" title={channel.base_url}>{channel.base_url}</small></td>
          <td>{providerLabels[channel.provider]}<small className="cell-note">{channel.has_key ? "已配置密钥" : "未配置密钥"}</small></td>
          <td><span>P{channel.priority} / W{channel.weight}</span><small className="cell-note">最大并发 {channel.max_concurrency}</small></td>
          <td><Button variant="ghost" onClick={() => setDialog({ kind: "catalog", id: channel.id })}><BookOpen />{catalogModels(channel.catalog).length} 个模型</Button></td>
          <td><Enabled enabled={channel.enabled} /></td>
          <td><div className="row-actions">
            <Button variant="ghost" onClick={() => setDialog({ kind: "test", id: channel.id })}><Activity />测试</Button>
            {channel.provider === "opencode_go" && <Button variant="ghost" className="icon-button" title="用量限制" aria-label={`查看 ${channel.name} 的用量限制`} onClick={() => setDialog({ kind: "usage", id: channel.id })}><CircleGauge /></Button>}
            <Button variant="ghost" className="icon-button" title="编辑" aria-label={`编辑 ${channel.name}`} onClick={() => setDialog({ kind: "edit", id: channel.id })}><Pencil /></Button>
            <Button variant="ghost" className="icon-button" title="删除" aria-label={`删除 ${channel.name}`} onClick={() => setDialog({ kind: "delete", id: channel.id })}><Trash2 /></Button>
          </div></td>
        </tr>)}
      </Table> : !resource.error && <Empty title={channels.length ? "没有匹配的渠道" : "尚未配置渠道"} />}
    </Panel>
    {(dialog?.kind === "create" || (dialog?.kind === "edit" && selected)) && <ChannelEditor channel={selected} onClose={close} onSaved={() => { close(); resource.refresh(); setNotice("渠道已保存。"); }} />}
    {dialog?.kind === "delete" && selected && <DeleteDialog item={selected.name} onClose={close} remove={async () => {
      await api("/channels/" + encodeURIComponent(selected.id), { method: "DELETE" }); close(); resource.refresh(); setNotice("渠道已删除。");
    }} />}
    {dialog?.kind === "catalog" && selected && <ChannelCatalog channel={selected} onClose={close} onRefresh={resource.refresh} />}
    {dialog?.kind === "test" && selected && <ChannelTest channel={selected} onClose={close} />}
    {dialog?.kind === "usage" && selected && <ChannelUsage channel={selected} onClose={close} />}
    {channels.length > 0 && <div className="legend muted"><Badge>P</Badge> 优先级 <Badge>W</Badge> 权重</div>}
  </div>;
}
