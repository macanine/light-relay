"use client";

import { clsx, type ClassValue } from "clsx";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Inbox,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import Link from "next/link";
import { cloneElement, isValidElement, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ButtonHTMLAttributes, ComponentPropsWithRef, ReactElement, ReactNode, TextareaHTMLAttributes } from "react";
import { twMerge } from "tailwind-merge";
import { errorMessage } from "../lib/api";
import { formatCooldown, outcomeLabel } from "../lib/types";
import type { ChannelRuntimeStatus } from "../lib/types";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
type ButtonSize = "xs" | "sm" | "md";

const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--primary)] text-white hover:bg-[var(--primary-hover)] shadow-xs border border-transparent",
  secondary:
    "bg-[var(--surface-muted)] text-[var(--text)] hover:bg-[var(--border)] border border-transparent",
  outline:
    "bg-[var(--surface)] text-[var(--text)] border border-[var(--border)] hover:bg-[var(--surface-hover)] hover:border-[var(--border-strong)] shadow-2xs",
  ghost:
    "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] border border-transparent",
  danger:
    "bg-[var(--danger)] text-white hover:opacity-90 border border-transparent shadow-xs",
};

const buttonSizes: Record<ButtonSize, string> = {
  xs: "h-7 px-2.5 text-xs gap-1 rounded-md",
  sm: "h-8 px-3 text-xs gap-1.5 rounded-lg",
  md: "h-9 px-3.5 text-sm gap-2 rounded-lg",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

export function Button({
  variant = "outline",
  size = "sm",
  loading = false,
  icon,
  disabled,
  className,
  children,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={cn(
        "inline-flex items-center justify-center font-medium transition-colors whitespace-nowrap select-none cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]",
        buttonVariants[variant],
        buttonSizes[size],
        className,
      )}
      {...props}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" /> : icon ? <span className="shrink-0 inline-flex">{icon}</span> : null}
      {children}
    </button>
  );
}

export function Refresh({ loading, onClick, label = "刷新" }: { loading?: boolean; onClick: () => void; label?: string }) {
  return (
    <Button variant="outline" size="sm" loading={loading} icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={onClick}>
      {label}
    </Button>
  );
}

type Tone = "neutral" | "good" | "warn" | "bad" | "primary";
const badgeTones: Record<Tone, string> = {
  neutral: "bg-[var(--surface-muted)] text-[var(--text-secondary)] border-[var(--border)]",
  good: "bg-[var(--success-soft)] text-[var(--success)] border-[var(--success-border)]",
  warn: "bg-[var(--warning-soft)] text-[var(--warning)] border-[var(--warning-border)]",
  bad: "bg-[var(--danger-soft)] text-[var(--danger)] border-[var(--danger-border)]",
  primary: "bg-[var(--primary-soft)] text-[var(--primary)] border-[var(--primary-border)]",
};

export function Badge({
  children,
  tone = "neutral",
  className,
}: {
  children: ReactNode;
  tone?: Tone;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md border leading-tight whitespace-nowrap",
        badgeTones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Enabled({ enabled }: { enabled: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap">
      <span
        className={cn(
          "h-2 w-2 rounded-full",
          enabled ? "bg-[var(--success)] shadow-[0_0_0_3px_var(--success-soft)]" : "bg-[var(--text-muted)]/50",
        )}
      />
      <span className={enabled ? "text-[var(--text)]" : "text-[var(--text-muted)]"}>
        {enabled ? "已启用" : "已停用"}
      </span>
    </span>
  );
}

export function ChannelHealthBadge({
  enabled,
  runtime,
}: {
  enabled: boolean;
  runtime?: ChannelRuntimeStatus;
}) {
  if (!enabled) {
    return <Badge tone="neutral">已停用</Badge>;
  }
  if (!runtime) {
    return (
      <Badge tone="good">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
        就绪
      </Badge>
    );
  }
  // Channel-level cooldowns are the minimum over keys, so with several keys one healthy key hides
  // the others' state; read the keys individually.
  const keys = runtime.upstream_keys ? Object.values(runtime.upstream_keys) : [];
  const cooling = keys.filter((key) => !key.available).length;
  if (keys.length > 1 && cooling > 0 && cooling < keys.length) {
    return (
      <Badge tone="warn">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" />
        {cooling}/{keys.length} 把密钥冷却中
      </Badge>
    );
  }
  if (runtime.quarantined) {
    const cd = formatCooldown(runtime.quarantine_ms);
    return (
      <Badge tone="bad">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--danger)]" />
        已隔离{cd ? ` · ${cd}` : ""}
      </Badge>
    );
  }
  if (runtime.throttle_ms > 0) {
    return (
      <Badge tone="warn">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" />
        限流 · {formatCooldown(runtime.throttle_ms)}
      </Badge>
    );
  }
  if (runtime.unreachable_ms > 0) {
    return (
      <Badge tone="bad">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--danger)]" />
        不可达 · {formatCooldown(runtime.unreachable_ms)}
      </Badge>
    );
  }
  const openModels = runtime.models.filter((m) => m.circuit === "open").length;
  if (openModels > 0) {
    return (
      <Badge tone="warn">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" />
        部分熔断 ({openModels})
      </Badge>
    );
  }
  const halfOpen = runtime.models.filter((m) => m.circuit === "half_open").length;
  if (halfOpen > 0) {
    return (
      <Badge tone="warn">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" />
        待探测恢复 ({halfOpen})
      </Badge>
    );
  }
  return (
    <Badge tone="good">
      <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
      健康
    </Badge>
  );
}

export function Outcome({ value }: { value: string }) {
  const tone: Tone =
    value === "success" ? "good" : value === "failed" ? "bad" : value === "incomplete" ? "warn" : "neutral";
  return <Badge tone={tone}>{outcomeLabel(value)}</Badge>;
}

export function ErrorBox({ children, className }: { children?: ReactNode; className?: string }) {
  if (!children) return null;
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2.5 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs text-[var(--danger)] break-words",
        className,
      )}
    >
      <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function Notice({ children, className }: { children?: ReactNode; className?: string }) {
  if (!children) return null;
  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-2.5 rounded-lg border border-[var(--success-border)] bg-[var(--success-soft)] px-3.5 py-2.5 text-xs text-[var(--success)] break-words",
        className,
      )}
    >
      <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function Loading({ title = "正在加载…" }: { title?: string }) {
  return (
    <div className="flex min-h-[120px] items-center justify-center gap-2.5 text-xs text-[var(--text-muted)]" role="status">
      <Loader2 className="h-4 w-4 animate-spin text-[var(--primary)]" />
      <span>{title}</span>
    </div>
  );
}

export function Empty({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-muted)] text-[var(--text-muted)]">
        <Inbox className="h-5 w-5" />
      </div>
      <p className="text-sm font-medium text-[var(--text)]">{title}</p>
      {description && <p className="mt-1 text-xs text-[var(--text-muted)] max-w-md">{description}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function Card({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)] min-w-0",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Panel({
  title,
  detail,
  action,
  children,
  className,
  padded = false,
}: {
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return (
    <Card className={cn("overflow-hidden", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[var(--text)] leading-snug">{title}</h2>
          {detail && <p className="mt-0.5 text-xs text-[var(--text-muted)] truncate">{detail}</p>}
        </div>
        {action && <div className="flex items-center gap-2 shrink-0">{action}</div>}
      </div>
      <div className={padded ? "p-4" : ""}>{children}</div>
    </Card>
  );
}

export function PanelLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <Link
      className={cn(
        "inline-flex items-center gap-1 text-xs font-medium text-[var(--primary)] hover:underline underline-offset-4 whitespace-nowrap",
        className,
      )}
      href={href}
    >
      {children}
      <ArrowUpRight className="h-3.5 w-3.5" />
    </Link>
  );
}

export function ProgressBar({
  value,
  max = 100,
  tone = "primary",
  className,
}: {
  value: number;
  max?: number;
  tone?: "primary" | "good" | "warn" | "bad";
  className?: string;
}) {
  const ratio = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  const fill =
    tone === "good"
      ? "bg-[var(--success)]"
      : tone === "warn"
        ? "bg-[var(--warning)]"
        : tone === "bad"
          ? "bg-[var(--danger)]"
          : "bg-[var(--primary)]";
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]", className)}>
      <div className={cn("h-full rounded-full transition-all duration-300", fill)} style={{ width: `${ratio}%` }} />
    </div>
  );
}

export function Input({
  className,
  icon,
  ...props
}: ComponentPropsWithRef<"input"> & { icon?: ReactNode }) {
  return (
    <div className="relative flex items-center w-full">
      {icon && <span className="pointer-events-none absolute left-3 text-[var(--text-muted)] flex items-center">{icon}</span>}
      <input
        className={cn(
          "h-9 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)] placeholder:text-[var(--text-muted)]/75 transition-colors focus:border-[var(--primary)] focus:outline-none focus:ring-2 focus:ring-[var(--primary-soft)] disabled:opacity-50 disabled:cursor-not-allowed",
          icon && "pl-9",
          className,
        )}
        {...props}
      />
    </div>
  );
}

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] placeholder:text-[var(--text-muted)]/75 transition-colors focus:border-[var(--primary)] focus:outline-none focus:ring-2 focus:ring-[var(--primary-soft)] disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function NativeSelect({
  className,
  value,
  onChange,
  options,
  placeholder,
  disabled,
  id,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
}: {
  className?: string;
  value?: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}) {
  const missing = Boolean(value && !options.some((option) => option.value === value));
  return (
    <div className="relative w-full">
      <select
        id={id}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        disabled={disabled}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value)}
        className={cn(
          "h-9 w-full appearance-none rounded-lg border border-[var(--border)] bg-[var(--surface)] pl-3 pr-8 text-sm text-[var(--text)] transition-colors focus:border-[var(--primary)] focus:outline-none focus:ring-2 focus:ring-[var(--primary-soft)] disabled:opacity-50",
          !value && placeholder && "text-[var(--text-muted)]",
          className,
        )}
      >
        {(placeholder || !value) && <option value="" disabled={!placeholder}>{placeholder ?? "请选择"}</option>}
        {missing && <option value={value} disabled>{value}（不可用）</option>}
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
    </div>
  );
}

export function MultiSelect({
  value,
  onChange,
  options,
  placeholder = "选择或输入…",
  allowCustom = false,
  disabled = false,
  id,
  "aria-describedby": ariaDescribedBy,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  options: { value: string; label: string }[];
  placeholder?: string;
  allowCustom?: boolean;
  disabled?: boolean;
  id?: string;
  "aria-describedby"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const labelMap = useMemo(() => new Map(options.map((option) => [option.value, option.label])), [options]);
  const term = search.trim();
  const normalized = term.toLowerCase();
  const filtered = options.filter((option) => option.label.toLowerCase().includes(normalized) || option.value.toLowerCase().includes(normalized));
  const canAdd = allowCustom && term.length > 0 && !value.includes(term) && !labelMap.has(term);

  function close() {
    setOpen(false);
    setSearch("");
  }

  function toggle(item: string) {
    onChange(value.includes(item) ? value.filter((selected) => selected !== item) : [...value, item]);
  }

  function addCustom() {
    onChange([...value, term]);
    setSearch("");
    searchInput.current?.focus();
  }

  return (
    <div
      className="space-y-1.5"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onKeyDown={(event) => {
        if (!open || disabled) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
          trigger.current?.focus();
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-choice]"));
          if (!choices.length) return;
          event.preventDefault();
          const index = choices.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "ArrowDown" ? index + 1 : index - 1;
          (next < 0 ? searchInput.current : choices[Math.min(next, choices.length - 1)])?.focus();
        }
      }}
    >
      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)]">
        <button
          ref={trigger}
          id={id}
          type="button"
          aria-expanded={open && !disabled}
          aria-controls={open && !disabled ? panelId : undefined}
          aria-describedby={ariaDescribedBy}
          disabled={disabled}
          onClick={() => open ? close() : setOpen(true)}
          className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-left text-sm text-[var(--text)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--primary)] disabled:opacity-50"
        >
          <span>{value.length ? `已选 ${value.length} 项` : placeholder}</span>
          <ChevronsUpDown aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
        </button>
        {value.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2.5 pb-2.5">
            {value.map((item) => (
              <span key={item} className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] py-0.5 pl-2 pr-0.5 text-xs">
                <span className="truncate">{labelMap.get(item) ?? item}</span>
                <button
                  type="button"
                  aria-label={`移除 ${labelMap.get(item) ?? item}`}
                  disabled={disabled}
                  onClick={() => { trigger.current?.focus(); toggle(item); }}
                  className="grid size-7 shrink-0 cursor-pointer place-items-center rounded text-[var(--text-muted)] hover:text-[var(--danger)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] disabled:opacity-50"
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {open && !disabled && (
        <div id={panelId} className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2">
          <Input
            ref={searchInput}
            autoFocus
            aria-label="搜索选项"
            icon={<Search aria-hidden="true" className="size-3.5" />}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              const exact = filtered.find((option) => option.value === term);
              if (exact) toggle(exact.value);
              else if (canAdd) addCustom();
              else if (filtered.length === 1) toggle(filtered[0].value);
            }}
            placeholder={allowCustom ? "搜索或输入自定义值后回车…" : "搜索…"}
          />
          <div className="max-h-48 space-y-0.5 overflow-y-auto overscroll-contain">
            {canAdd && (
              <button type="button" data-choice onClick={addCustom} className="flex min-h-9 w-full cursor-pointer items-center rounded-md px-2.5 text-left text-xs text-[var(--primary)] hover:bg-[var(--primary-soft)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--primary)]">
                添加「{term}」
              </button>
            )}
            {filtered.map((option) => {
              const selected = value.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  data-choice
                  aria-pressed={selected}
                  onClick={() => toggle(option.value)}
                  className={cn(
                    "flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 text-left text-xs focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--primary)]",
                    selected ? "bg-[var(--primary-soft)] font-medium text-[var(--primary)]" : "hover:bg-[var(--surface-muted)]",
                  )}
                >
                  <span className="min-w-0 break-words">{option.label}</span>
                  {selected && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
                </button>
              );
            })}
            {!filtered.length && !canAdd && <p className="py-3 text-center text-xs text-[var(--text-muted)]">无匹配项</p>}
          </div>
          {value.length > 0 && (
            <div className="flex justify-end border-t border-[var(--border)] pt-1">
              <Button variant="ghost" size="xs" onClick={() => { searchInput.current?.focus(); onChange([]); }}>清空已选</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  id,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)] disabled:opacity-50 disabled:cursor-not-allowed",
        checked ? "bg-[var(--primary)]" : "bg-[var(--border-strong)]",
      )}
    >
      <span
        className={cn(
          "pointer-events-none block h-4 w-4 rounded-full bg-white shadow-sm transition-transform",
          checked ? "translate-x-4" : "translate-x-0",
        )}
      />
    </button>
  );
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  "aria-label": ariaLabel,
}: {
  value: T;
  options: { label: string; value: T }[];
  onChange: (value: T) => void;
  "aria-label"?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] p-0.5"
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              "px-2.5 py-1 text-xs font-medium rounded-md transition-all cursor-pointer whitespace-nowrap",
              active
                ? "bg-[var(--surface)] text-[var(--text)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text)]",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function Tabs({
  activeKey,
  onChange,
  items,
}: {
  activeKey: string;
  onChange: (key: string) => void;
  items: { key: string; label: ReactNode; badge?: ReactNode }[];
}) {
  return (
    <div className="flex items-center gap-1 border-b border-[var(--border)] overflow-x-auto">
      {items.map((item) => {
        const active = item.key === activeKey;
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => onChange(item.key)}
            className={cn(
              "inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 -mb-px whitespace-nowrap transition-colors cursor-pointer",
              active
                ? "border-[var(--primary)] text-[var(--primary)]"
                : "border-transparent text-[var(--text-muted)] hover:text-[var(--text)]",
            )}
          >
            {item.label}
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}

export function Field({
  label,
  hint,
  required,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const control = isValidElement<{ id?: string; "aria-describedby"?: string }>(children) &&
    (children.type === Input || children.type === Textarea || children.type === NativeSelect || children.type === MultiSelect || children.type === Switch)
    ? children : null;
  return (
    <div className={cn("space-y-1.5", className)}>
      {control ? (
        <label htmlFor={control.props.id ?? id} className="block text-xs font-medium text-[var(--text-secondary)]">
          {label}{required && <span aria-hidden="true" className="ml-0.5 text-[var(--danger)]">*</span>}
        </label>
      ) : <span className="block text-xs font-medium text-[var(--text-secondary)]">{label}{required && " *"}</span>}
      <div>{control ? cloneElement(control, {
        id: control.props.id ?? id,
        "aria-describedby": [control.props["aria-describedby"], hint && control.type !== Switch ? hintId : null].filter(Boolean).join(" ") || undefined,
      }) : children}</div>
      {hint && <p id={hintId} className="text-[11px] text-[var(--text-muted)] leading-relaxed">{hint}</p>}
    </div>
  );
}

export function Modal({
  open = true,
  title,
  detail,
  onClose,
  children,
  footer,
  maxWidth = "max-w-lg",
  closeOnBackdrop = true,
}: {
  open?: boolean;
  title: ReactNode;
  detail?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  maxWidth?: string;
  closeOnBackdrop?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/50 backdrop-blur-[2px]"
        onClick={() => {
          if (closeOnBackdrop) onClose();
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          "relative z-10 w-full rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-lg)] overflow-hidden flex flex-col max-h-[90vh]",
          maxWidth,
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-[var(--text)] leading-snug">{title}</h3>
            {detail && <p className="mt-1 text-xs text-[var(--text-muted)]">{detail}</p>}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto px-5 py-4 space-y-4">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] bg-[var(--surface-muted)]/40 px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function Drawer({
  open = true,
  title,
  subtitle,
  extra,
  onClose,
  children,
  footer,
  widthClass = "max-w-2xl",
  closeOnBackdrop = false,
}: {
  open?: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  extra?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  widthClass?: string;
  closeOnBackdrop?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={() => {
          if (closeOnBackdrop) onClose();
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          "relative z-10 flex h-full w-full flex-col border-l border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-lg)]",
          widthClass,
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 py-4 shrink-0">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-[var(--text)] leading-snug">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs text-[var(--text-muted)] truncate">{subtitle}</p>}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {extra}
            <button
              type="button"
              aria-label="关闭抽屉"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] bg-[var(--surface-muted)]/40 px-5 py-3 shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function DropdownMenu({
  trigger,
  items,
}: {
  trigger: ReactElement<ButtonProps>;
  items: { key: string; label: string; icon?: ReactNode; danger?: boolean; disabled?: boolean; onClick: () => void }[];
}) {
  const menuId = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      const panel = menu.current;
      if (panel?.matches(":popover-open") && !(event.target instanceof Node && panel.contains(event.target))) {
        panel.hidePopover();
      }
    }
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [open]);

  return (
    <div ref={anchor} className="inline-block">
      {cloneElement(trigger, { popoverTarget: menuId })}
      <div
        id={menuId}
        ref={menu}
        popover="auto"
        onToggle={(event) => {
          const visible = event.newState === "open";
          setOpen(visible);
          if (visible) event.currentTarget.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
        }}
        onBeforeToggle={(event) => {
          const box = anchor.current?.getBoundingClientRect();
          if (event.newState !== "open" || !box) return;
          const below = window.innerHeight - box.bottom - 12;
          const above = box.top - 12;
          const opensAbove = below < Math.min(items.length * 36 + 8, 200) && above > below;
          Object.assign(event.currentTarget.style, {
            top: opensAbove ? "auto" : `${box.bottom + 4}px`,
            bottom: opensAbove ? `${window.innerHeight - box.top + 4}px` : "auto",
            right: `${Math.max(8, Math.min(window.innerWidth - box.right, window.innerWidth - 184))}px`,
            maxHeight: `${Math.max(48, opensAbove ? above : below)}px`,
          });
        }}
        className="fixed inset-auto m-0 min-w-44 max-w-[calc(100vw-1rem)] overflow-y-auto whitespace-normal rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1 text-left shadow-[var(--shadow-md)]"
      >
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            disabled={item.disabled}
            onClick={() => { menu.current?.hidePopover(); item.onClick(); }}
            className={cn(
              "flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--primary)] disabled:opacity-40",
              item.danger ? "text-[var(--danger)] hover:bg-[var(--danger-soft)]" : "text-[var(--text)] hover:bg-[var(--surface-muted)]",
            )}
          >
            {item.icon}<span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function Details({ value, title = "原始 JSON" }: { value: unknown; title?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-muted)]/40 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-muted)] cursor-pointer"
      >
        <span>{title}</span>
        <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <pre className="max-h-72 overflow-auto border-t border-[var(--border)] bg-[var(--surface)] p-3 text-[11px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-all">
          {JSON.stringify(value, null, 2)}
        </pre>
      )}
    </div>
  );
}

export function useAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setError("");
    setBusy(true);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { run, busy, error, setError };
}

export function DeleteDialog({
  item,
  onClose,
  remove,
  extra,
}: {
  item: string;
  onClose: () => void;
  remove: () => Promise<void>;
  extra?: ReactNode;
}) {
  const action = useAction();
  return (
    <Modal
      title={`删除「${item}」？`}
      onClose={() => {
        if (!action.busy) onClose();
      }}
      closeOnBackdrop={!action.busy}
      footer={
        <>
          <Button variant="outline" disabled={action.busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="danger" loading={action.busy} onClick={() => void action.run(remove)}>
            确认删除
          </Button>
        </>
      }
    >
      <p className="text-sm text-[var(--text-secondary)]">此操作将从网关中永久删除「{item}」。</p>
      {extra}
      <ErrorBox>{action.error}</ErrorBox>
    </Modal>
  );
}

export function Pagination({
  offset,
  count,
  limit,
  loading,
  onChange,
}: {
  offset: number;
  count: number;
  limit: number;
  loading: boolean;
  onChange: (offset: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] px-4 py-3 text-xs text-[var(--text-muted)]">
      <span>{count ? `显示第 ${offset + 1}–${offset + count} 条` : "本页没有记录"}</span>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="xs"
          disabled={loading || !offset}
          icon={<ChevronLeft className="h-3.5 w-3.5" />}
          onClick={() => onChange(Math.max(0, offset - limit))}
        >
          上一页
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={loading || count < limit}
          onClick={() => onChange(offset + limit)}
        >
          下一页
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

export function Dialog({
  title,
  detail,
  children,
  onClose,
}: {
  title: string;
  detail?: string;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <Modal title={title} detail={detail} onClose={onClose}>
      {children}
    </Modal>
  );
}
