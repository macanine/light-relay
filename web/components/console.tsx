"use client";

import { Activity, KeyRound, LayoutDashboard, LogOut, Moon, Radio, Route, ScrollText, Server, Settings2, ShieldCheck, Sun, Workflow } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { admin, ApiContext, ApiError, errorMessage, useApi } from "../lib/api";
import { sections } from "../lib/types";
import type { Section, Session } from "../lib/types";
import { Channels } from "./channels";
import { Dashboard } from "./dashboard";
import { Keys } from "./keys";
import { Logs } from "./logs";
import { Models } from "./models";
import type { ModelSeed } from "./models";
import { Routing } from "./routing";
import { Sessions } from "./sessions";
import { Settings } from "./settings";
import { Button, Dialog, ErrorBox, Field, FormActions, Loading, Notice, useAction } from "./ui";

const icons = {
  dashboard: LayoutDashboard, channels: Server, models: Workflow, routing: Route,
  sessions: Activity, logs: ScrollText, settings: Settings2, keys: KeyRound,
};

type Screen = { section: Section; requestId?: string; modelSeed?: ModelSeed };

function Brand() {
  return <div className="brand"><span className="brand-icon"><Radio /></span><strong>Light Relay</strong></div>;
}

function ThemeSwitch({ className = "" }: { className?: string }) {
  const [dark, setDark] = useState(false);
  useEffect(() => { setDark(document.documentElement.dataset.theme === "dark"); }, []);
  const Icon = dark ? Sun : Moon;
  const title = dark ? "切换到浅色主题" : "切换到深色主题";
  return <Button className={`theme-switch ${className}`} variant="ghost" title={title} aria-label={title} onClick={() => {
    const theme = dark ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("light-relay-theme", theme); } catch { /* Theme still applies for this page. */ }
    setDark(!dark);
  }}><Icon aria-hidden="true" /><span>{dark ? "浅色" : "深色"}</span></Button>;
}

function PasswordForm({ session, onSaved, onCancel }: { session: Session; onSaved: (session: Session) => void; onCancel?: () => void }) {
  const action = useAction();
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const current_password = String(fields.get("current_password") ?? "");
    const new_password = String(fields.get("new_password") ?? "");
    void action.run(async () => {
      if (new_password !== fields.get("confirm_password")) throw new Error("两次输入的新密码不一致。");
      const updated = await admin<Session>("/password", { method: "PUT", csrf: session.csrf, body: { current_password, new_password } });
      onSaved(updated);
    });
  }}>
    <Field label="当前密码"><input name="current_password" type="password" required autoComplete="current-password" maxLength={1024} /></Field>
    <Field label="新密码" hint="至少 8 个字符。"><input name="new_password" type="password" required minLength={8} maxLength={1024} autoComplete="new-password" /></Field>
    <Field label="确认新密码"><input name="confirm_password" type="password" required minLength={8} maxLength={1024} autoComplete="new-password" /></Field>
    <ErrorBox>{action.error}</ErrorBox>
    <FormActions>{onCancel && <Button onClick={onCancel}>取消</Button>}<Button variant="primary" type="submit" disabled={action.busy}>{action.busy ? "正在保存…" : "保存新密码"}</Button></FormActions>
  </form>;
}

function InitialPasswordChange({ session, onSaved, onSignOut }: { session: Session; onSaved: (session: Session) => void; onSignOut: () => void }) {
  const action = useAction();
  return <main className="login-screen" id="main-content">
    <div className="login-box">
      <ThemeSwitch className="login-theme" />
      <Brand />
      <div className="login-heading"><h1>修改初始密码</h1></div>
      <PasswordForm session={session} onSaved={onSaved} />
      <ErrorBox>{action.error}</ErrorBox>
      <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(async () => {
        await admin("/logout", { method: "POST", csrf: session.csrf });
        onSignOut();
      })}><LogOut />退出登录</Button>
    </div>
  </main>;
}

function SignIn({ onSignIn, status, onRetry, checking }: { onSignIn: (session: Session) => void; status: string; onRetry: () => void; checking: boolean }) {
  const action = useAction();
  return <main className="login-screen" id="main-content">
    <div className="login-box">
      <ThemeSwitch className="login-theme" />
      <Brand />
      {checking ? <Loading title="正在检查登录状态…" /> : <>
        <div className="login-heading"><h1>管理员登录</h1></div>
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const password = new FormData(event.currentTarget).get("password");
          void action.run(async () => {
            await admin("/login", { method: "POST", body: { password } });
            const session = await admin<Session>("/session");
            if (!session.authenticated || !session.csrf) throw new Error("无法建立会话，请检查浏览器是否允许 Cookie。");
            onSignIn(session);
          });
        }}>
          <Field label="管理员密码"><input name="password" type="password" required autoComplete="current-password" maxLength={1024} /></Field>
          <ErrorBox>{action.error || status}</ErrorBox>
          <Button variant="primary" type="submit" disabled={action.busy}><ShieldCheck />{action.busy ? "正在登录…" : "登录"}</Button>
          {status && <Button variant="ghost" onClick={onRetry}>检查连接</Button>}
        </form>
      </>}
    </div>
  </main>;
}

function Shell({ section, requestId, modelSeed, onSignOut, session, onSession }: Screen & { onSignOut: () => void; session: Session; onSession: (session: Session) => void }) {
  const api = useApi();
  const action = useAction();
  const [changingPassword, setChangingPassword] = useState(false);
  const [notice, setNotice] = useState("");
  const current = sections.find((item) => item.slug === section)!;
  return <div className="shell">
    <a href="#main-content" className="skip-link">跳到主要内容</a>
    <aside className="sidebar">
      <Link className="brand-link" href="/" aria-label="Light Relay 总览"><Brand /></Link>
      <nav className="navigation" aria-label="网关管理导航">
        {sections.map((item) => {
          const Icon = icons[item.slug];
          return <Link key={item.slug} href={item.slug === "dashboard" ? "/" : "/" + item.slug} className="nav-item" aria-current={section === item.slug ? "page" : undefined}><Icon /><span>{item.label}</span></Link>;
        })}
      </nav>
    </aside>
    <div className="workspace">
      <header className="topbar"><div className="topbar-actions">
        <ThemeSwitch />
        <Button variant="ghost" aria-label="修改密码" title="修改密码" onClick={() => { setNotice(""); setChangingPassword(true); }}><KeyRound />修改密码</Button>
        <Button variant="ghost" onClick={() => void action.run(async () => { await api("/logout", { method: "POST" }); onSignOut(); })} disabled={action.busy}><LogOut />退出</Button>
      </div></header>
      <main id="main-content" className="main" tabIndex={-1}>
        <div className="page-heading"><h1>{current.label}</h1></div>
        <ErrorBox>{action.error}</ErrorBox>
        <Notice>{notice}</Notice>
        {section === "dashboard" && <Dashboard />}
        {section === "channels" && <Channels />}
        {section === "models" && <Models key={modelSeed ? modelSeed.channel + ":" + modelSeed.upstream : "models"} seed={modelSeed} />}
        {section === "routing" && <Routing requestId={requestId} onSessionExpired={onSignOut} />}
        {section === "sessions" && <Sessions />}
        {section === "logs" && <Logs key={requestId ?? "logs"} requestId={requestId} />}
        {section === "settings" && <Settings />}
        {section === "keys" && <Keys />}
      </main>
    </div>
    {changingPassword && <Dialog title="修改管理员密码" detail="修改后，其他设备上的管理会话会退出。" onClose={() => setChangingPassword(false)}>
      <PasswordForm session={session} onCancel={() => setChangingPassword(false)} onSaved={(updated) => {
        onSession(updated); setChangingPassword(false); setNotice("密码已更新。");
      }} />
    </Dialog>}
  </div>;
}

export function Console(screen: Screen) {
  const [session, setSession] = useState<Session>();
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    admin<Session>("/session", { signal: controller.signal }).then(
      (value) => { if (!controller.signal.aborted) setSession(value); },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setStatus(errorMessage(error));
        setSession({ authenticated: false });
      },
    );
    return () => controller.abort();
  }, [revision]);

  const onSignOut = useCallback(() => setSession({ authenticated: false }), []);
  const csrf = session?.csrf;
  const authenticatedRequest = useCallback<typeof admin>(async (path, options) => {
    try { return await admin(path, { ...options, csrf }); }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      throw error;
    }
  }, [csrf, onSignOut]);

  if (!session?.authenticated) return <SignIn status={status} checking={!session} onRetry={() => {
    setSession(undefined); setStatus(""); setRevision((value) => value + 1);
  }} onSignIn={(value) => { setStatus(""); setSession(value); }} />;
  if (session.must_change_password) return <InitialPasswordChange session={session} onSaved={setSession} onSignOut={onSignOut} />;
  return <ApiContext.Provider value={authenticatedRequest}><Shell {...screen} onSignOut={onSignOut} session={session} onSession={setSession} /></ApiContext.Provider>;
}
