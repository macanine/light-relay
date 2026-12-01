import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestHeaders = [
  "accept", "content-type", "cookie", "if-match", "last-event-id",
  "origin", "sec-fetch-site", "x-csrf-token",
];
const responseHeaders = [
  "content-type", "retry-after", "www-authenticate", "etag",
  // Downloads (CSV / config export) and playground request correlation.
  "content-disposition", "x-gateway-request-id",
];

async function proxy(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  if (path.some((part) => part === "." || part === ".." || /[/\\]/.test(part))) {
    return Response.json({ error: "无效的 API 路径" }, { status: 400 });
  }
  const target = new URL(process.env.GATEWAY_URL ?? "http://127.0.0.1:8080");
  target.pathname = `/admin/v1/${path.map(encodeURIComponent).join("/")}`;
  target.search = request.nextUrl.search;
  const headers: http.OutgoingHttpHeaders = {
    host: request.headers.get("host") ?? request.nextUrl.host,
    "accept-encoding": "identity",
  };
  for (const name of requestHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }

  try {
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    if (body) headers["content-length"] = body.length;
    const transport = target.protocol === "https:" ? https : http;
    const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const outgoing = transport.request(target, { method: request.method, headers, signal: request.signal }, resolve);
      outgoing.once("error", reject);
      outgoing.end(body);
    });
    const outgoing = new Headers({ "Cache-Control": "no-store, no-transform" });
    for (const name of responseHeaders) {
      const value = upstream.headers[name];
      if (typeof value === "string") outgoing.set(name, value);
    }
    for (const value of upstream.headers["set-cookie"] ?? []) outgoing.append("Set-Cookie", value);
    if (outgoing.get("content-type")?.startsWith("text/event-stream")) {
      outgoing.set("X-Accel-Buffering", "no");
    }
    const status = upstream.statusCode ?? 502;
    if (request.method === "HEAD" || status === 204 || status === 205 || status === 304) {
      upstream.resume();
      return new Response(null, { status, headers: outgoing });
    }
    return new Response(Readable.toWeb(upstream) as ReadableStream<Uint8Array>, { status, headers: outgoing });
  } catch {
    return Response.json({ error: "网关不可用" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as DELETE, proxy as PATCH, proxy as HEAD };
