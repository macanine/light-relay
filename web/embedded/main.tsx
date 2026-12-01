import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Console } from "../components/console";
import { findSection, useLocation } from "./navigation";
import "../app/globals.css";

function singleParam(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function App() {
  const { pathname, searchParams } = useLocation();
  const section = findSection(pathname);
  const label = section?.label ?? "页面不存在";
  useEffect(() => { document.title = `${label} · Light Relay`; }, [label]);

  if (!section) return <main className="main"><h1>{label}</h1><a href="/">返回概览</a></main>;

  const requestId = singleParam(searchParams, "request_id")?.trim() || undefined;
  const channel = singleParam(searchParams, "channel");
  const upstream = singleParam(searchParams, "upstream");
  const modelSeed = channel !== undefined && upstream !== undefined ? { channel, upstream } : undefined;
  const create = singleParam(searchParams, "new") === "1";
  return <Console section={section.slug} requestId={requestId} modelSeed={modelSeed} create={create} />;
}

createRoot(document.getElementById("root")!).render(<App />);
