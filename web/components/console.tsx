"use client";

import {
  Activity,
  ChevronDown,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquareText,
  Moon,
  Radio,
  Route,
  ScrollText,
  Server,
  Settings2,
  Sun,
  UserRound,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Toaster, toast } from "sonner";
import { admin, ApiContext, ApiError, CsrfContext, errorMessage, useApi } from "../lib/api";
import { sections } from "../lib/types";
import type { Section, Session } from "../lib/types";
import { Channels } from "./channels";
import { Dashboard } from "./dashboard";
import { Keys } from "./keys";
import { Playground } from "./playground";
import { Logs } from "./logs";
import { Models } from "./models";
import type { ModelSeed } from "./models";
import { Routing } from "./routing";
import { Sessions } from "./sessions";
import { Settings } from "./settings";
import { Button, Card, DropdownMenu, ErrorBox, Field, Input, Loading, Modal, cn, useAction } from "./ui";

const icons: Record<Section, typeof LayoutDashboard> = {
  dashboard: LayoutDashboard,
  channels: Server,
  models: Workflow,
  routing: Route,
  sessions: Activity,
  logs: ScrollText,
  keys: KeyRound,
  playground: MessageSquareText,
  settings: Settings2,
};

const navigationGroups = [
  { label: "监控与观测", pages: ["dashboard", "routing", "logs", "sessions"] as const },
  { label: "网关配置", pages: ["channels", "models", "keys", "settings"] as const },
  { label: "工具", pages: ["playground"] as const },
];

// `create` opens the section's "new item" form directly (used by the dashboard setup guide).
type Screen = { section: Section; requestId?: string; modelSeed?: ModelSeed; create?: boolean };
type ThemeControl = { dark: boolean; toggleTheme: () => void };

function Brand() {
  return (
    <span className="inline-flex items-center gap-2.5 text-[var(--text)] whitespace-nowrap">
      <span className="grid h-8 w-8 place-items-center rounded-xl bg-[var(--primary)] text-white shadow-xs">
        <Radio className="h-4 w-4 stroke-[2.4]" />
      </span>
      <span className="flex flex-col leading-none">
        <strong className="text-sm font-bold tracking-tight">Light Relay</strong>
        <span className="text-[10px] font-medium text-[var(--text-muted)] mt-0.5">LLM Gateway</span>
      </span>
    </span>
  );
}

function ThemeButton({ dark, toggleTheme }: ThemeControl) {
  const title = dark ? "切换到浅色主题" : "切换到深色主题";
  return (
    <Button
      variant="ghost"
      size="sm"
      title={title}
      aria-label={title}
      onClick={toggleTheme}
      className="h-8 w-8 p-0"
      icon={dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    />
  );
}

function PasswordForm({
  session,
  onSaved,
  onCancel,
}: {
  session: Session;
  onSaved: (session: Session) => void;
  onCancel?: () => void;
}) {
  const action = useAction();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (newPassword.length < 8) {
      action.setError("新密码至少需要 8 个字符");
      return;
    }
    if (newPassword !== confirmPassword) {
      action.setError("两次输入的新密码不一致");
      return;
    }
    void action.run(async () => {
      const updated = await admin<Session>("/password", {
        method: "PUT",
        csrf: session.csrf,
        body: { current_password: currentPassword, new_password: newPassword },
      });
      onSaved(updated);
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="当前密码" required>
        <Input
          type="password"
          autoComplete="current-password"
          maxLength={1024}
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
        />
      </Field>
      <Field label="新密码" required hint="至少 8 个字符，且不能与初始密码相同">
        <Input
          type="password"
          autoComplete="new-password"
          maxLength={1024}
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          required
        />
      </Field>
      <Field label="确认新密码" required>
        <Input
          type="password"
          autoComplete="new-password"
          maxLength={1024}
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
        />
      </Field>
      <ErrorBox>{action.error}</ErrorBox>
      <div className="flex items-center justify-end gap-2 pt-2">
        {onCancel && (
          <Button variant="outline" onClick={onCancel} disabled={action.busy}>
            取消
          </Button>
        )}
        <Button type="submit" variant="primary" loading={action.busy} className={onCancel ? "" : "w-full"}>
          保存新密码
        </Button>
      </div>
    </form>
  );
}

function SignIn({
  session,
  status,
  onRetry,
  onSession,
  onSignOut,
  appearance,
}: {
  session?: Session;
  status: string;
  onRetry: () => void;
  onSession: (value: Session) => void;
  onSignOut: () => void;
  appearance: ThemeControl;
}) {
  const action = useAction();
  const [password, setPassword] = useState("");
  const setup = session?.must_change_password;

  function login(e: React.FormEvent) {
    e.preventDefault();
    if (!password) {
      action.setError("请输入管理员密码");
      return;
    }
    void action.run(async () => {
      await admin("/login", { method: "POST", body: { password } });
      const updated = await admin<Session>("/session");
      if (!updated.authenticated || !updated.csrf) {
        throw new Error("无法建立会话，请检查浏览器是否允许 Cookie。");
      }
      onSession(updated);
    });
  }

  return (
    <main
      id="main-content"
      className="relative min-h-dvh flex items-center justify-center p-4 bg-[radial-gradient(ellipse_at_50%_0%,var(--primary-soft),transparent_60%)]"
    >
      <div className="absolute right-4 top-4">
        <ThemeButton {...appearance} />
      </div>
      <Card className="w-full max-w-[400px] p-6 sm:p-8 shadow-[var(--shadow-lg)]">
        <Brand />
        <h1 className="mt-6 mb-5 text-xl font-bold tracking-tight text-[var(--text)]">
          {setup ? "修改初始密码" : "管理员登录"}
        </h1>
        {!session ? (
          <Loading title="正在检查登录状态…" />
        ) : setup ? (
          <div className="space-y-4">
            <PasswordForm session={session} onSaved={onSession} />
            <ErrorBox>{action.error}</ErrorBox>
            <Button
              variant="ghost"
              className="w-full"
              loading={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await admin("/logout", { method: "POST", csrf: session.csrf });
                  onSignOut();
                })
              }
            >
              退出登录
            </Button>
          </div>
        ) : (
          <form onSubmit={login} className="space-y-4">
            <Field label="管理员密码" required>
              <Input
                type="password"
                autoComplete="current-password"
                maxLength={1024}
                placeholder="默认初始密码 123456"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
              />
            </Field>
            <ErrorBox>{action.error || status}</ErrorBox>
            <Button type="submit" variant="primary" size="md" className="w-full" loading={action.busy}>
              登录控制台
            </Button>
            {status && (
              <Button variant="ghost" className="w-full" onClick={onRetry}>
                重试连接
              </Button>
            )}
          </form>
        )}
      </Card>
    </main>
  );
}

function Navigation({ section, onNavigate }: { section: Section; onNavigate?: () => void }) {
  return (
    <nav aria-label="网关管理导航" className="space-y-5">
      {navigationGroups.map((group) => (
        <div key={group.label}>
          <div className="px-2.5 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            {group.label}
          </div>
          <ul className="space-y-0.5">
            {group.pages.map((slug) => {
              const Icon = icons[slug];
              const active = section === slug;
              const label = sections.find((item) => item.slug === slug)?.label ?? slug;
              return (
                <li key={slug}>
                  <Link
                    href={slug === "dashboard" ? "/" : `/${slug}`}
                    aria-current={active ? "page" : undefined}
                    onClick={onNavigate}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors",
                      active
                        ? "bg-[var(--primary-soft)] text-[var(--primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]",
                    )}
                  >
                    <Icon className={cn("h-4 w-4 shrink-0", active ? "text-[var(--primary)]" : "text-[var(--text-muted)]")} />
                    <span>{label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function Shell({
  section,
  requestId,
  modelSeed,
  create,
  onSignOut,
  session,
  onSession,
  appearance,
}: Screen & {
  onSignOut: () => void;
  session: Session;
  onSession: (session: Session) => void;
  appearance: ThemeControl;
}) {
  const api = useApi();
  const action = useAction();
  const [mobileNav, setMobileNav] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const current = sections.find((item) => item.slug === section)!;
  const groupLabel = navigationGroups.find((g) => (g.pages as readonly Section[]).includes(section))?.label;

  return (
    <div className="min-h-dvh flex bg-[var(--bg)] text-[var(--text)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-[var(--primary)] focus:px-3 focus:py-2 focus:text-white"
      >
        跳到主要内容
      </a>

      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-56 lg:shrink-0 lg:flex-col border-r border-[var(--border)] bg-[var(--surface)] sticky top-0 h-dvh">
        <div className="h-14 flex items-center px-4 border-b border-[var(--border)]">
          <Link href="/" aria-label="Light Relay 数据看板">
            <Brand />
          </Link>
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-4">
          <Navigation section={section} />
        </div>
        <div className="border-t border-[var(--border)] px-4 py-3 text-[11px] text-[var(--text-muted)] flex items-center justify-between">
          <span>OpenAI 兼容网关</span>
          <span className="inline-flex items-center gap-1 text-[var(--success)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
            运行中
          </span>
        </div>
      </aside>

      {/* Main Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-14 flex items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)]/85 backdrop-blur-md px-4 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <Button
              variant="ghost"
              size="sm"
              className="lg:hidden h-8 w-8 p-0"
              aria-label="打开导航"
              onClick={() => setMobileNav(true)}
              icon={<Menu className="h-4 w-4" />}
            />
            <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)] truncate">
              <span>{groupLabel}</span>
              <span aria-hidden="true">/</span>
              <strong className="text-sm font-semibold text-[var(--text)]">{current.label}</strong>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <ThemeButton {...appearance} />
            <DropdownMenu
              trigger={
                <Button variant="ghost" size="sm" icon={<UserRound className="h-4 w-4" />}>
                  <span>管理员</span>
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                </Button>
              }
              items={[
                {
                  key: "password",
                  label: "修改密码",
                  icon: <KeyRound className="h-3.5 w-3.5" />,
                  onClick: () => setChangingPassword(true),
                },
                {
                  key: "logout",
                  label: "退出登录",
                  icon: <LogOut className="h-3.5 w-3.5" />,
                  disabled: action.busy,
                  onClick: () =>
                    void action.run(async () => {
                      await api("/logout", { method: "POST" });
                      onSignOut();
                    }),
                },
              ]}
            />
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="flex-1 w-full max-w-[1480px] mx-auto px-4 sm:px-6 py-5 pb-12 focus:outline-none">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h1 className="text-xl font-bold tracking-tight text-[var(--text)]">{current.label}</h1>
          </div>
          {action.error && <ErrorBox className="mb-4">{action.error}</ErrorBox>}
          {section === "dashboard" && <Dashboard />}
          {section === "channels" && <Channels create={create} />}
          {section === "models" && (
            <Models key={modelSeed ? `${modelSeed.channel}:${modelSeed.upstream}` : "models"} seed={modelSeed} />
          )}
          {section === "routing" && <Routing requestId={requestId} onSessionExpired={onSignOut} />}
          {section === "sessions" && <Sessions />}
          {section === "logs" && <Logs key={requestId ?? "logs"} requestId={requestId} />}
          {section === "settings" && <Settings />}
          {section === "keys" && <Keys create={create} />}
          {section === "playground" && <Playground />}
        </main>
      </div>

      {/* Mobile Navigation Drawer */}
      {mobileNav && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-black/45 backdrop-blur-[2px]" onClick={() => setMobileNav(false)} />
          <div className="relative z-10 w-64 max-w-[80vw] h-full bg-[var(--surface)] border-r border-[var(--border)] flex flex-col">
            <div className="h-14 flex items-center justify-between px-4 border-b border-[var(--border)]">
              <Brand />
              <button
                type="button"
                aria-label="关闭导航"
                onClick={() => setMobileNav(false)}
                className="p-1 rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-muted)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              <Navigation section={section} onNavigate={() => setMobileNav(false)} />
            </div>
          </div>
        </div>
      )}

      {changingPassword && (
        <Modal
          title="修改管理员密码"
          detail="修改密码后，其他已登录设备将需要重新登录。"
          onClose={() => setChangingPassword(false)}
        >
          <PasswordForm
            session={session}
            onCancel={() => setChangingPassword(false)}
            onSaved={(updated) => {
              onSession(updated);
              setChangingPassword(false);
              toast.success("管理员密码已更新");
            }}
          />
        </Modal>
      )}
    </div>
  );
}

export function Console(screen: Screen) {
  const [dark, setDark] = useState(false);
  const [session, setSession] = useState<Session>();
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setDark(document.documentElement.dataset.theme === "dark");
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    admin<Session>("/session", { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) setSession(value);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setStatus(errorMessage(error));
        setSession({ authenticated: false });
      },
    );
    return () => controller.abort();
  }, [revision]);

  const onSignOut = useCallback(() => {
    setStatus("");
    setSession({ authenticated: false });
  }, []);

  const csrf = session?.csrf;
  const authenticatedRequest = useCallback<typeof admin>(
    async (path, options) => {
      try {
        return await admin(path, { ...options, csrf });
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) onSignOut();
        throw error;
      }
    },
    [csrf, onSignOut],
  );

  function onSession(value: Session) {
    setStatus("");
    setSession(value);
  }

  const appearance: ThemeControl = {
    dark,
    toggleTheme: () => {
      const mode = dark ? "light" : "dark";
      document.documentElement.dataset.theme = mode;
      try {
        localStorage.setItem("light-relay-theme", mode);
      } catch {
        // Ignore storage restrictions.
      }
      setDark(!dark);
    },
  };

  return (
    <>
      <Toaster theme={dark ? "dark" : "light"} position="top-right" richColors closeButton />
      {!session?.authenticated || session.must_change_password ? (
        <SignIn
          session={session}
          status={status}
          appearance={appearance}
          onSession={onSession}
          onSignOut={onSignOut}
          onRetry={() => {
            setSession(undefined);
            setStatus("");
            setRevision((value) => value + 1);
          }}
        />
      ) : (
        <CsrfContext.Provider value={csrf}>
        <ApiContext.Provider value={authenticatedRequest}>
          <Shell
            {...screen}
            session={session}
            onSession={onSession}
            onSignOut={onSignOut}
            appearance={appearance}
          />
        </ApiContext.Provider>
        </CsrfContext.Provider>
      )}
    </>
  );
}
