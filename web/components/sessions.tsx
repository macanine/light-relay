"use client";

import { ArrowRightLeft, Link2, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useApi, useResource } from "../lib/api";
import { formatDate, formatNumber, query, upstreamKeyLabels } from "../lib/types";
import type { AccessKey, Channel, RouteEvent } from "../lib/types";
import {
  Button,
  Details,
  Drawer,
  Empty,
  ErrorBox,
  Field,
  Input,
  Loading,
  NativeSelect,
  Pagination,
  Panel,
  PanelLink,
  Refresh,
  useAction,
} from "./ui";

interface SessionRow {
  session_id: string;
  expires_at: number;
  channel_id: string;
  upstream_key_id?: string;
  version: number;
}

const resourceKinds = {
  response: "响应 (response)",
  conversation: "对话 (conversation)",
  file: "文件 (file)",
  container: "容器 (container)",
  vector_store: "向量存储 (vector_store)",
  prompt: "提示词 (prompt)",
  item: "条目 (item)",
  audio: "音频 (audio)",
};

const resourceOptions = Object.entries(resourceKinds).map(([value, label]) => ({ value, label }));
const pageSize = 30;

function BindingEditor({
  channels,
  onClose,
  onSaved,
}: {
  channels: Channel[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const api = useApi();
  const keys = useResource<AccessKey[]>("/keys");
  const action = useAction();
  const channelOptions = channels.map((channel) => ({ value: channel.id, label: channel.name }));

  const [keyId, setKeyId] = useState("");
  const [channelId, setChannelId] = useState(channelOptions[0]?.value ?? "");
  const [upstreamKeyId, setUpstreamKeyId] = useState("");
  const [kind, setKind] = useState<keyof typeof resourceKinds>("response");
  const [rawId, setRawId] = useState("");
  const [ttlSecs, setTtlSecs] = useState("");
  const upstreamKeys = channels.find((channel) => channel.id === channelId)?.upstream_keys ?? [];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!keyId || !channelId || !rawId.trim()) {
      action.setError("请选择密钥、渠道并输入上游资源 ID");
      return;
    }
    await action.run(async () => {
      const result = await api<{ channel_id: string; expires_at: number }>("/resource-bindings", {
        method: "POST",
        body: {
          key_id: keyId,
          channel_id: channelId,
          upstream_key_id: upstreamKeyId || undefined,
          kind,
          raw_id: rawId.trim(),
          ttl_secs: ttlSecs.trim() ? Number(ttlSecs) : undefined,
        },
      });
      onSaved(`资源绑定已登记，有效期至 ${formatDate(result.expires_at)}`);
    });
  }

  return (
    <Drawer
      title="登记硬资源绑定"
      subtitle="将上游资源绑定到拥有它的上游密钥"
      widthClass="max-w-lg"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            form="resource-binding-form"
            variant="primary"
            icon={<Link2 className="h-3.5 w-3.5" />}
            loading={action.busy}
            disabled={!keys.data?.length || !channelOptions.length}
          >
            登记绑定
          </Button>
        </>
      }
    >
      <form id="resource-binding-form" onSubmit={(e) => void submit(e)} className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="网关 API 密钥" required>
            <NativeSelect
              value={keyId}
              onChange={setKeyId}
              placeholder="请选择密钥"
              options={(keys.data ?? []).map((k) => ({ value: k.id, label: k.name }))}
            />
          </Field>
          <Field label="所属渠道" required>
            <NativeSelect
              value={channelId}
              onChange={(value) => {
                setChannelId(value);
                setUpstreamKeyId("");
              }}
              placeholder="请选择渠道"
              options={channelOptions}
            />
          </Field>
          {upstreamKeys.length > 0 && (
            <Field label="所属上游密钥" required>
              <NativeSelect
                value={upstreamKeyId || channelId}
                onChange={setUpstreamKeyId}
                options={[
                  { value: channelId, label: "主密钥" },
                  ...upstreamKeys.map((key) => ({ value: key.id, label: key.name || key.id.slice(-8) })),
                ]}
              />
            </Field>
          )}
          <Field label="资源类型" required>
            <NativeSelect
              value={kind}
              onChange={(v) => setKind(v as keyof typeof resourceKinds)}
              options={resourceOptions}
            />
          </Field>
          <Field label="有效期（秒）" hint="留空默认为 30 天">
            <Input
              type="number"
              min={1}
              placeholder="2592000"
              value={ttlSecs}
              onChange={(e) => setTtlSecs(e.target.value)}
            />
          </Field>
        </div>
        <Field label="上游资源 ID" required>
          <Input
            placeholder="例如 resp_abc123 或 file-xyz"
            value={rawId}
            onChange={(e) => setRawId(e.target.value)}
            className="mono"
          />
        </Field>
        <ErrorBox>{keys.error || action.error}</ErrorBox>
      </form>
    </Drawer>
  );
}

function Migrations({
  session,
  names,
  upstreamKeys,
  onClose,
}: {
  session: SessionRow;
  upstreamKeys: Map<string, string>;
  names: Map<string, string>;
  onClose: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const migrations = useResource<RouteEvent[]>(
    query(`/sessions/${encodeURIComponent(session.session_id)}/migrations`, { limit: pageSize, offset }),
  );
  const rows = migrations.data;

  return (
    <Drawer
      title="会话迁移记录"
      subtitle={session.session_id}
      widthClass="max-w-xl"
      onClose={onClose}
      extra={<Refresh loading={migrations.loading} onClick={migrations.refresh} />}
    >
      <div className="space-y-3">
        <ErrorBox>{migrations.error}</ErrorBox>
        {migrations.loading && <Loading />}
        {rows && rows.length === 0 && <Empty title="此会话暂无迁移记录" />}
        {rows && rows.length > 0 && (
          <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)]">
            {rows
              .slice()
              .reverse()
              .map((event) => {
                const detail = event.detail as {
                  from?: unknown;
                  from_upstream_key_id?: string;
                  upstream_key_id?: string;
                  prefix_opportunity_loss?: unknown;
                } | null;
                const from = typeof detail?.from === "string" ? names.get(detail.from) ?? detail.from : "原渠道";
                const to = event.channel_id ? names.get(event.channel_id) ?? event.channel_id : "–";
                const fromKey = detail?.from_upstream_key_id;
                const toKey = detail?.upstream_key_id;
                return (
                  <div key={event.seq} className="p-3.5 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <strong className="text-[var(--text)]">
                        {from}{fromKey && ` · ${upstreamKeys.get(fromKey) ?? fromKey.slice(-8)}`} → {to}{toKey && ` · ${upstreamKeys.get(toKey) ?? toKey.slice(-8)}`}
                      </strong>
                      <PanelLink href={query("/routing", { request_id: event.request_id })}>回放路由</PanelLink>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)]">
                      <span>{formatDate(event.at)}</span>
                      {typeof detail?.prefix_opportunity_loss === "number" && (
                        <span>前缀机会损失：{formatNumber(detail.prefix_opportunity_loss)} 个边界</span>
                      )}
                    </div>
                    <Details value={event.detail} title="迁移详情" />
                  </div>
                );
              })}
          </div>
        )}
        {rows && (offset > 0 || rows.length >= pageSize) && (
          <Pagination
            offset={offset}
            count={rows.length}
            limit={pageSize}
            loading={migrations.loading}
            onChange={setOffset}
          />
        )}
      </div>
    </Drawer>
  );
}

export function Sessions() {
  const channels = useResource<Channel[]>("/channels");
  const [offset, setOffset] = useState(0);
  const [channelId, setChannelId] = useState("");
  const [selected, setSelected] = useState<SessionRow>();
  const [binding, setBinding] = useState(false);

  const sessions = useResource<SessionRow[]>(
    query("/sessions", { channel_id: channelId || undefined, offset, limit: pageSize }),
  );
  const names = new Map((channels.data ?? []).map((c) => [c.id, c.name]));
  const upstreamKeys = upstreamKeyLabels(channels.data ?? []);
  const channelOptions = (channels.data ?? []).map((c) => ({ value: c.id, label: c.name }));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="w-64">
          <NativeSelect
            aria-label="按渠道筛选会话"
            value={channelId}
            placeholder="所有渠道"
            options={channelOptions}
            onChange={(value) => {
              setChannelId(value);
              setOffset(0);
            }}
          />
        </div>
        <div className="flex items-center gap-2">
          <Refresh
            loading={channels.loading || sessions.loading}
            onClick={() => {
              channels.refresh();
              sessions.refresh();
            }}
          />
          <Button
            variant="primary"
            size="sm"
            icon={<Plus className="h-3.5 w-3.5" />}
            disabled={!channelOptions.length}
            onClick={() => setBinding(true)}
          >
            登记资源绑定
          </Button>
        </div>
      </div>

      <ErrorBox>{sessions.error || channels.error}</ErrorBox>

      <Panel title="活跃会话亲和绑定">
        {sessions.loading && !sessions.data ? (
          <Loading />
        ) : (sessions.data ?? []).length === 0 ? (
          <Empty title="暂无活跃会话" description="客户端携带 X-Session-Id 或 prompt_cache_key 时，网关会记录绑定的上游密钥。" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">会话摘要 ID</th>
                  <th className="px-4 py-2.5 text-left font-medium">绑定渠道 / 上游密钥</th>
                  <th className="px-4 py-2.5 text-left font-medium">CAS 版本</th>
                  <th className="px-4 py-2.5 text-left font-medium">到期时间</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {(sessions.data ?? []).map((session) => (
                  <tr key={session.session_id} className="hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-2.5">
                      <code className="mono font-medium text-[var(--text)] break-all">{session.session_id}</code>
                    </td>
                    <td className="px-4 py-2.5 font-medium text-[var(--text-secondary)]">
                      {names.get(session.channel_id) ?? session.channel_id}
                      <div className="text-[var(--text-muted)]">
                        {session.upstream_key_id
                          ? upstreamKeys.get(session.upstream_key_id) ?? session.upstream_key_id.slice(-8)
                          : "主密钥"}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 tabular-nums text-[var(--text-muted)]">v{session.version}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-[var(--text-secondary)]">
                      {formatDate(session.expires_at)}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Button
                        variant="ghost"
                        size="xs"
                        icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
                        onClick={() => setSelected(session)}
                      >
                        迁移记录
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {sessions.data && (offset > 0 || sessions.data.length >= pageSize) && (
          <Pagination
            offset={offset}
            count={sessions.data.length}
            limit={pageSize}
            loading={sessions.loading}
            onChange={setOffset}
          />
        )}
      </Panel>

      {selected && (
        <Migrations key={selected.session_id} session={selected} names={names} upstreamKeys={upstreamKeys} onClose={() => setSelected(undefined)} />
      )}

      {binding && (
        <BindingEditor
          channels={channels.data ?? []}
          onClose={() => setBinding(false)}
          onSaved={(msg) => {
            setBinding(false);
            toast.success(msg);
          }}
        />
      )}
    </div>
  );
}
