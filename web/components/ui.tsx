"use client";

import { AlertCircle, ArrowUpRight, Inbox, LoaderCircle, RefreshCw, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { errorMessage } from "../lib/api";
import { outcomeLabel } from "../lib/types";

export function Button({ className = "", variant = "secondary", type = "button", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger" }) {
  return <button {...props} type={type} className={`button button-${variant} ${className}`} />;
}

export function Refresh({ loading, onClick }: { loading?: boolean; onClick: () => void }) {
  return <Button onClick={onClick} disabled={loading}><RefreshCw className={loading ? "spin" : ""} />刷新</Button>;
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "good" | "warn" | "bad" }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Enabled({ enabled }: { enabled: boolean }) {
  return <Badge tone={enabled ? "good" : "neutral"}><span className="status-dot" />{enabled ? "已启用" : "已停用"}</Badge>;
}

export function ErrorBox({ children }: { children?: ReactNode }) {
  return children ? <div className="feedback feedback-error" role="alert"><AlertCircle />{children}</div> : null;
}

export function Notice({ children }: { children?: ReactNode }) {
  return children ? <div className="feedback feedback-success" role="status">{children}</div> : null;
}

export function Loading({ title = "正在加载…" }: { title?: string }) {
  return <div className="empty compact" role="status"><LoaderCircle className="spin" />{title}</div>;
}

export function Empty({ title, action }: { title: string; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Inbox /></span><strong>{title}</strong>{action}</div>;
}

export function Panel({ title, detail, action, children, className = "" }: { title: string; detail?: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={`panel ${className}`}><header className="panel-heading"><div><h2>{title}</h2>{detail && <p>{detail}</p>}</div>{action}</header>{children}</section>;
}

export function PanelLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link className="text-link" href={href}>{children}<ArrowUpRight /></Link>;
}

export function Table({ columns, children, label }: { columns: string[]; children: ReactNode; label: string }) {
  return <div className="table-wrap"><table aria-label={label}><thead><tr>{columns.map((column, index) => <th key={index} scope="col">{column || <span className="sr-only">操作</span>}</th>)}</tr></thead><tbody>{children}</tbody></table></div>;
}

export function Dialog({ title, detail, children, onClose }: { title: string; detail?: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const detailId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} className="dialog" aria-labelledby={titleId} aria-describedby={detail ? detailId : undefined} onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="dialog-header"><div><h2 id={titleId}>{title}</h2>{detail && <p id={detailId}>{detail}</p>}</div><Button aria-label="关闭对话框" className="icon-button" variant="ghost" onClick={onClose}><X /></Button></div>
    <div className="dialog-body">{children}</div>
  </dialog>;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Toggle({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="toggle"><span><strong>{label}</strong>{hint && <small>{hint}</small>}</span><input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} /></label>;
}

export function FormActions({ children }: { children: ReactNode }) {
  return <div className="form-actions">{children}</div>;
}

export function Details({ value, title = "响应详情" }: { value: unknown; title?: string }) {
  return <details className="details"><summary>{title}</summary><pre>{JSON.stringify(value, null, 2)}</pre></details>;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(task: () => Promise<void>) {
    setError("");
    setBusy(true);
    try { await task(); }
    catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  return { run, busy, error };
}

export function DeleteDialog({ item, onClose, remove }: { item: string; onClose: () => void; remove: () => Promise<void> }) {
  const action = useAction();
  return <Dialog title={`删除「${item}」？`} onClose={onClose}>
    <p className="muted">此操作将从网关中永久删除「{item}」。</p>
    <ErrorBox>{action.error}</ErrorBox>
    <FormActions><Button onClick={onClose}>取消</Button><Button variant="danger" disabled={action.busy} onClick={() => void action.run(remove)}>{action.busy ? "正在删除…" : "删除"}</Button></FormActions>
  </Dialog>;
}

export function ModelInput({ value, onChange, choices, required = false }: { value: string; onChange: (value: string) => void; choices: string[]; required?: boolean }) {
  const id = useId();
  return <><input value={value} onChange={(event) => onChange(event.target.value)} list={choices.length ? id : undefined} required={required} placeholder="选择或输入模型 ID" autoComplete="off" />
    {choices.length > 0 && <datalist id={id}>{choices.map((item) => <option key={item} value={item} />)}</datalist>}</>;
}

export function Pagination({ offset, count, limit, loading, onChange }: { offset: number; count: number; limit: number; loading: boolean; onChange: (offset: number) => void }) {
  return <div className="pagination"><span>{count ? `显示第 ${offset + 1}–${offset + count} 条` : "本页没有记录"}</span><div className="toolbar-actions"><Button disabled={loading || !offset} onClick={() => onChange(Math.max(0, offset - limit))}>上一页</Button><Button disabled={loading || count < limit} onClick={() => onChange(offset + limit)}>下一页</Button></div></div>;
}

export function Outcome({ value }: { value: string }) {
  const tone = value === "success" ? "good" : value === "failed" ? "bad" : value === "incomplete" ? "warn" : "neutral";
  return <Badge tone={tone}>{outcomeLabel(value)}</Badge>;
}
