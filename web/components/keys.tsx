"use client";

import { Copy, Ellipsis, Eye, KeyRound, Plus, Search, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useApi, useResource } from "../lib/api";
import { formatDate, formatMs, formatNumber, providerLabels } from "../lib/types";
import type { AccessKey, Channel, Data, ModelRoute } from "../lib/types";
import {
  Badge,
  Button,
  DeleteDialog,
  Details,
  Drawer,
  DropdownMenu,
  Empty,
  Enabled,
  ErrorBox,
  Field,
  Input,
  Loading,
  Modal,
  MultiSelect,
  Notice,
  Panel,
  Refresh,
  Switch,
  useAction,
} from "./ui";

function KeyEditor({
  item,
  onClose,
  onSaved,
}: {
  item?: AccessKey;
  onClose: () => void;
  onSaved: (key?: string) => void;
}) {
  const api = useApi();
  const action = useAction();
  const routes = useResource<ModelRoute[]>("/models");
  const channels = useResource<Channel[]>("/channels");

  const [name, setName] = useState(item?.name ?? "");
  const [models, setModels] = useState<string[]>(item?.models ?? []);
  const [channelIds, setChannelIds] = useState<string[]>(item?.channel_ids ?? []);
  const [enabled, setEnabled] = useState(item?.enabled ?? true);

  const modelChoices = [...new Set(routes.data?.map((r) => r.model) ?? [])]
    .sort()
    .map((m) => ({ value: m, label: m }));
  const channelChoices = (channels.data ?? []).map((c) => ({
    value: c.id,
    label: `${c.name} (${providerLabels[c.provider]})`,
  }));

  async function saveKey(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      action.setError("请输入 API 密钥名称");
      return;
    }
    await action.run(async () => {
      const result = await api<AccessKey>(item ? `/keys/${encodeURIComponent(item.id)}` : "/keys", {
        method: item ? "PUT" : "POST",
        body: {
          name: name.trim(),
          enabled,
          models: [...new Set(models.map((m) => m.trim()).filter(Boolean))],
          channel_ids: channelIds,
        },
      });
      if (!result.key) toast.success("API 密钥已保存");
      onSaved(result.key);
    });
  }

  return (
    <Drawer
      title={item ? "编辑 API 密钥" : "签发 API 密钥"}
      subtitle="配置访问模型范围与允许调度的上游渠道范围"
      widthClass="max-w-lg"
      onClose={() => {
        if (!action.busy) onClose();
      }}
      footer={
        <>
          <Button variant="outline" disabled={action.busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form="key-editor-form" variant="primary" loading={action.busy}>
            {item ? "保存密钥" : "签发密钥"}
          </Button>
        </>
      }
    >
      <form id="key-editor-form" onSubmit={(e) => void saveKey(e)} className="space-y-4">
        <Field label="密钥名称" required>
          <Input
            placeholder="例如：生产环境 Agent 集群"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={action.busy}
          />
        </Field>

        <Field label="允许访问的公开模型" hint="留空表示允许访问网关上的所有公开模型。支持输入自定义模型名后回车。">
          <MultiSelect
            value={models}
            onChange={setModels}
            options={modelChoices}
            placeholder="全部公开模型"
            allowCustom
            disabled={action.busy}
          />
        </Field>

        <Field label="允许使用的上游渠道" hint="留空表示不限制渠道；勾选后该密钥的请求与 /v1/models 列表仅限于所选渠道。">
          <MultiSelect
            value={channelIds}
            onChange={setChannelIds}
            options={channelChoices}
            placeholder="全部可用渠道"
            disabled={action.busy}
          />
        </Field>

        <div className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 px-4 py-3">
          <div>
            <div className="text-xs font-medium text-[var(--text)]">启用此密钥</div>
            <div className="text-[11px] text-[var(--text-muted)]">停用后使用该密钥的 /v1 请求将立即返回 401</div>
          </div>
          <Switch checked={enabled} onChange={setEnabled} disabled={action.busy} aria-label="启用密钥" />
        </div>

        <ErrorBox>{action.error}</ErrorBox>
      </form>
    </Drawer>
  );
}

function SecretDialog({ secret, onClose }: { secret: string; onClose: () => void }) {
  const action = useAction();
  const [copied, setCopied] = useState(false);

  return (
    <Modal
      title="API 密钥已签发"
      detail="请立即复制保存，处于安全考虑网关仅显示这一次完整密钥。"
      onClose={onClose}
      closeOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            完成
          </Button>
          <Button
            variant="primary"
            icon={<Copy className="h-3.5 w-3.5" />}
            loading={action.busy}
            onClick={() =>
              void action.run(async () => {
                if (!navigator.clipboard) throw new Error("请手动选中输入框内容复制。");
                await navigator.clipboard.writeText(secret);
                setCopied(true);
                toast.success("已复制到剪贴板");
              })
            }
          >
            复制密钥
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Input
          readOnly
          value={secret}
          className="mono text-xs bg-[var(--surface-muted)]"
          onFocus={(e) => e.currentTarget.select()}
          aria-label="新签发的 API 密钥"
        />
        <ErrorBox>{action.error}</ErrorBox>
        {copied && <Notice>密钥已复制到剪贴板。</Notice>}
      </div>
    </Modal>
  );
}

function KeyUsage({ item, onClose }: { item: AccessKey; onClose: () => void }) {
  const usage = useResource<Data>(`/keys/${encodeURIComponent(item.id)}/usage`);

  return (
    <Modal
      title={`${item.name} · 用量统计`}
      onClose={onClose}
      footer={
        <>
          <Refresh loading={usage.loading} onClick={usage.refresh} />
          <Button variant="primary" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <ErrorBox>{usage.error}</ErrorBox>
      {usage.loading && <Loading />}
      {usage.data && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div className="rounded-xl border border-[var(--border)] p-3">
              <div className="text-[var(--text-muted)]">请求总数 / 成功</div>
              <div className="mt-1 text-base font-semibold tabular-nums">
                {formatNumber(usage.data.requests)} / {formatNumber(usage.data.success)}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border)] p-3">
              <div className="text-[var(--text-muted)]">总 Token / 缓存命中</div>
              <div className="mt-1 text-base font-semibold tabular-nums">
                {formatNumber(usage.data.total_tokens)} / {formatNumber(usage.data.cached_tokens)}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border)] p-3">
              <div className="text-[var(--text-muted)]">平均 TTFT / 总耗时</div>
              <div className="mt-1 text-sm font-medium tabular-nums">
                {formatMs(usage.data.avg_ttft_ms)} / {formatMs(usage.data.avg_elapsed_ms)}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border)] p-3">
              <div className="text-[var(--text-muted)]">上次使用</div>
              <div className="mt-1 text-sm font-medium">{formatDate(usage.data.last_used_at)}</div>
            </div>
          </div>
          <Details value={usage.data} title="完整用量 JSON" />
        </div>
      )}
    </Modal>
  );
}

export function Keys() {
  const api = useApi();
  const keys = useResource<AccessKey[]>("/keys");
  const channels = useResource<Channel[]>("/channels");

  const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "edit" | "usage" | "delete"; item: AccessKey }>();
  const [secret, setSecret] = useState("");
  const [search, setSearch] = useState("");

  const channelNames = new Map((channels.data ?? []).map((c) => [c.id, c.name]));
  const term = search.trim().toLowerCase();
  const matches = (keys.data ?? []).filter((item) =>
    [item.name, item.id, ...item.models].some((field) => field.toLowerCase().includes(term)),
  );
  const close = () => setDialog(undefined);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="w-full sm:w-80">
          <Input
            icon={<Search className="h-3.5 w-3.5" />}
            placeholder="搜索名称、密钥 ID 或模型…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="flex items-center gap-2">
          <Refresh loading={keys.loading} onClick={keys.refresh} />
          <Button variant="primary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setDialog({ kind: "create" })}>
            签发密钥
          </Button>
        </div>
      </div>

      <ErrorBox>{keys.error}</ErrorBox>

      <Panel title="网关 API 密钥" detail={`已签发 ${keys.data?.length ?? 0} 个密钥`}>
        {keys.loading && !keys.data ? (
          <Loading />
        ) : matches.length === 0 ? (
          <Empty
            title={keys.data?.length ? "没有匹配的 API 密钥" : "尚未签发 API 密钥"}
            action={
              !keys.data?.length && (
                <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setDialog({ kind: "create" })}>
                  签发第一个密钥
                </Button>
              )
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">名称 / ID</th>
                  <th className="px-4 py-2.5 text-left font-medium">可访问模型</th>
                  <th className="px-4 py-2.5 text-left font-medium">渠道范围</th>
                  <th className="px-4 py-2.5 text-left font-medium">创建时间</th>
                  <th className="px-4 py-2.5 text-left font-medium">状态</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {matches.map((item) => (
                  <tr key={item.id} className="hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5 font-semibold text-[var(--text)]">
                        <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>{item.name}</span>
                      </div>
                      <div className="mt-0.5 mono text-[11px] text-[var(--text-muted)]">{item.id}</div>
                    </td>
                    <td className="px-4 py-3">
                      {item.models.length ? (
                        <div className="flex flex-wrap gap-1 max-w-[240px]">
                          {item.models.map((m) => (
                            <Badge key={m}>{m}</Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[var(--text-muted)]">全部模型</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {item.channel_ids?.length ? (
                        <div className="flex flex-wrap gap-1 max-w-[220px]">
                          {item.channel_ids.map((cid) => (
                            <Badge key={cid} tone="primary">
                              {channelNames.get(cid) ?? cid}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[var(--text-muted)]">全部渠道</span>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-[var(--text-secondary)]">
                      {formatDate(item.created_at)}
                    </td>
                    <td className="px-4 py-3">
                      <Enabled enabled={item.enabled} />
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="xs"
                          icon={<Eye className="h-3.5 w-3.5" />}
                          onClick={() => setDialog({ kind: "usage", item })}
                        >
                          用量
                        </Button>
                        <Button variant="outline" size="xs" onClick={() => setDialog({ kind: "edit", item })}>
                          编辑
                        </Button>
                        <DropdownMenu
                          trigger={
                            <Button
                              variant="ghost"
                              size="xs"
                              aria-label={`${item.name} 更多操作`}
                              icon={<Ellipsis className="h-4 w-4" />}
                            />
                          }
                          items={[
                            {
                              key: "delete",
                              label: "删除密钥",
                              icon: <Trash2 className="h-3.5 w-3.5" />,
                              danger: true,
                              onClick: () => setDialog({ kind: "delete", item }),
                            },
                          ]}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {(dialog?.kind === "create" || dialog?.kind === "edit") && (
        <KeyEditor
          item={dialog.kind === "edit" ? dialog.item : undefined}
          onClose={close}
          onSaved={(value) => {
            close();
            keys.refresh();
            if (value) setSecret(value);
          }}
        />
      )}

      {dialog?.kind === "usage" && <KeyUsage item={dialog.item} onClose={close} />}

      {dialog?.kind === "delete" && (
        <DeleteDialog
          item={dialog.item.name}
          onClose={close}
          remove={async () => {
            await api(`/keys/${encodeURIComponent(dialog.item.id)}`, { method: "DELETE" });
            close();
            keys.refresh();
            toast.success("API 密钥已删除");
          }}
        />
      )}

      {secret && <SecretDialog secret={secret} onClose={() => setSecret("")} />}
    </div>
  );
}
