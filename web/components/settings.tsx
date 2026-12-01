"use client";

import { Save } from "lucide-react";
import { useState } from "react";
import { useApi, useResource } from "../lib/api";
import type { Settings as SettingsValues } from "../lib/types";
import { Button, ErrorBox, Field, Loading, Notice, Panel, Refresh, Toggle, useAction } from "./ui";

type BooleanField = "affinity" | "prefix" | "failover";
type NumberField = Exclude<keyof SettingsValues, BooleanField>;

export function Settings() {
  const api = useApi();
  const resource = useResource<SettingsValues>("/settings");
  const action = useAction();
  const [draft, setDraft] = useState<SettingsValues>();
  const [saved, setSaved] = useState(false);
  const config = draft ?? resource.data;
  function toggle(field: BooleanField, name: string, hint: string) {
    return <Toggle label={name} hint={hint} checked={config?.[field] ?? false} onChange={(value) => {
      if (config) setDraft({ ...config, [field]: value });
      setSaved(false);
    }} />;
  }
  function numberInput(field: NumberField, name: string, min: number) {
    return <Field label={name}><input name={field} type="number" key={field + (resource.data?.[field] ?? "")} defaultValue={config?.[field]} required min={min} onInput={() => setSaved(false)} /></Field>;
  }
  return <div className="stack">
    <ErrorBox>{resource.error || action.error}</ErrorBox><Notice>{saved ? "网关设置已保存。" : undefined}</Notice>
    {!config && resource.loading && <Loading />}
    {config && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const body = { ...config,
        session_ttl_secs: Number(fields.get("session_ttl_secs")), prefix_ttl_secs: Number(fields.get("prefix_ttl_secs")),
        max_attempts: Number(fields.get("max_attempts")), breaker_failures: Number(fields.get("breaker_failures")),
        breaker_cooldown_secs: Number(fields.get("breaker_cooldown_secs")), probe_interval_secs: Number(fields.get("probe_interval_secs")),
      };
      void action.run(async () => {
        await api("/settings", { method: "PUT", body });
        setDraft(body);
        setSaved(true);
        resource.refresh();
      });
    }}>
      <div className="page-toolbar toolbar-end"><Refresh loading={resource.loading} onClick={() => { setDraft(undefined); setSaved(false); resource.refresh(); }} /><Button type="submit" variant="primary" disabled={action.busy || resource.loading}><Save />{action.busy ? "正在保存…" : "保存设置"}</Button></div>
      <div className="settings-grid">
        <Panel title="路由亲和性">
          <div className="panel-body stack">
            {toggle("affinity", "会话亲和性", "优先使用已绑定到会话的上游账号。")}
            {toggle("prefix", "前缀亲和性", "优先使用曾处理过相同请求前缀的上游账号。")}
            <div className="form-grid">{numberInput("session_ttl_secs", "会话有效期（秒，0 为自动）", 0)}{numberInput("prefix_ttl_secs", "前缀有效期（秒，0 为自动）", 0)}</div>
          </div>
        </Panel>
        <Panel title="故障转移">
          <div className="panel-body stack">
            {toggle("failover", "启用故障转移", "满足重试条件时，允许切换到其他符合条件的渠道。")}
            {numberInput("max_attempts", "每个请求的最大尝试次数", 1)}
          </div>
        </Panel>
        <Panel title="熔断机制" className="settings-wide">
          <div className="panel-body form-grid three">
            {numberInput("breaker_failures", "触发熔断的失败次数", 1)}
            {numberInput("breaker_cooldown_secs", "冷却时间（秒）", 1)}
            {numberInput("probe_interval_secs", "探测间隔（秒）", 1)}
          </div>
        </Panel>
      </div>
    </form>}
    {!config && resource.error && <Refresh loading={resource.loading} onClick={resource.refresh} />}
  </div>;
}
