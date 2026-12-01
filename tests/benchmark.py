#!/usr/bin/env python3
"""Compare a loopback fixture with the gateway, using an isolated PostgreSQL database."""
import argparse
import base64
import concurrent.futures
import json
import os
import platform
import resource
import secrets
import subprocess
import threading
import time
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from urllib.parse import urlsplit

from gateway_smoke import Upstream, admin_http, eventually, http, port, setup_admin


def measure(base, token, model, stream, total, workers):
    data = {"model": model, "messages": [{"role": "user", "content": "benchmark"}], "stream": stream}

    def request(_):
        start = time.perf_counter()
        status, _, _ = http(base, "/v1/chat/completions", token, data)
        return status, (time.perf_counter() - start) * 1000

    start = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
        result = list(executor.map(request, range(total)))
    seconds = time.perf_counter() - start
    times = sorted(ms for status, ms in result if status == 200)
    return {"requests": total, "concurrency": workers, "errors": total - len(times),
            "qps": round(total / seconds, 2),
            **{f"p{p}_ms": round(times[min(len(times) - 1, (len(times) * p + 99) // 100 - 1)], 2) if times else None
               for p in (50, 95, 99)}}


def measure_stream(base, token, model, total, workers, turns=1):
    address = urlsplit(base)
    headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    def session(index):
        connection = HTTPConnection(address.hostname, address.port, timeout=5)
        messages = []
        if turns > 1:
            messages.append({"role": "system", "content": f"Session {index}\n" + "Context block for continuation. " * 780})
        try:
            for turn in range(1, turns + 1):
                messages.append({"role": "user", "content": f"Turn {turn}. Reply with only DONE."})
                body = json.dumps({"model": model, "messages": messages, "stream": True}).encode()
                start = time.perf_counter()
                connection.request("POST", "/v1/chat/completions", body, headers)
                with connection.getresponse() as response:
                    headers_ms = (time.perf_counter() - start) * 1000
                    if response.status != 200 or response.headers.get_content_type() != "text/event-stream":
                        return None
                    first_text_ms = None
                    data_lines = []
                    answer = []
                    done = False
                    for line in response:
                        line = line.rstrip(b"\r\n")
                        if line.startswith(b"data:"):
                            data_lines.append(line[5:].removeprefix(b" "))
                        if line or not data_lines:
                            continue
                        data = b"\n".join(data_lines)
                        data_lines.clear()
                        if data == b"[DONE]":
                            done = True
                            continue
                        for choice in json.loads(data).get("choices", []):
                            text = choice.get("delta", {}).get("content")
                            if isinstance(text, str) and text:
                                if first_text_ms is None:
                                    first_text_ms = (time.perf_counter() - start) * 1000
                                answer.append(text)
                    if not done or first_text_ms is None:
                        return None
                messages.append({"role": "assistant", "content": "".join(answer)})
            return headers_ms, first_text_ms, (time.perf_counter() - start) * 1000, len(body)
        finally:
            connection.close()

    start = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
        samples = [sample for sample in executor.map(session, range(total)) if sample is not None]
    seconds = time.perf_counter() - start
    result = {"sessions": total, "concurrency": workers, "errors": total - len(samples),
              "sessions_per_second": round(total / seconds, 2), "measured_turn": turns,
              "body_bytes": samples[0][3] if samples else None}
    for column, measure in enumerate(("headers", "ttft", "total")):
        times = sorted(sample[column] for sample in samples)
        for p in (50, 95, 99):
            index = (len(times) * p + 99) // 100 - 1
            key = f"p{p}_ms" if measure == "total" else f"p{p}_{measure}_ms"
            result[key] = round(times[index], 2) if times else None
    return result

def main():
    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument("--requests", type=int, default=48)
    options.add_argument("--workers", type=int, default=6)
    args = options.parse_args()
    assert args.requests > 0 and args.workers > 0 and os.environ.get("DATABASE_URL")
    server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    secret = os.environ.get("SMOKE_RELAY_SECRET") or base64.urlsafe_b64encode(bytes(32)).decode().rstrip("=")
    model = "bench-" + secrets.token_hex(4)
    address = f"127.0.0.1:{port()}"
    base = f"http://{address}"
    upstream = f"http://127.0.0.1:{server.server_port}"
    process = subprocess.Popen([os.environ.get("RELAY_BIN", "target/debug/light-relay")], env={
        **os.environ, "RELAY_LISTEN": address, "RELAY_SECRET": secret,
        "RELAY_ALLOW_HTTP": "1", "RUST_LOG": "error",
    })
    try:
        eventually(lambda: http(base, "/readyz")[0] == 200)
        auth = setup_admin(base)
        channel = admin_http(base, "/channels", auth, {"name": model, "provider": "openai", "base_url": upstream + "/v1",
                       "key": "test-secret", "max_concurrency": args.workers + 2})[2]
        assert admin_http(base, "/models", auth, {"model": model, "upstream_model": "native-a", "channel_id": channel["id"]})[0] == 201
        key = admin_http(base, "/keys", auth, {"name": model, "models": [model]})[2]["key"]
        for stream in (False, True):
            measure(base, key, model, stream, args.workers, args.workers)
        output = {"platform": platform.platform(), "arch": platform.machine(), "cpu_count": os.cpu_count(), "transport": "loopback HTTP/1.1",
                  "json": {"direct": measure(upstream, None, "native-a", False, args.requests, args.workers),
                           "gateway": measure(base, key, model, False, args.requests, args.workers)},
                  "sse": {"direct": measure_stream(upstream, None, "native-a", args.requests, args.workers),
                          "gateway": measure_stream(base, key, model, args.requests, args.workers)},
                  "continuation_sse": {"direct": measure_stream(upstream, None, "native-a", args.requests, args.workers, turns=3),
                                       "gateway": measure_stream(base, key, model, args.requests, args.workers, turns=3)}}
        output["gateway_rss_kib_at_end"] = int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(process.pid)]))
        process.terminate()
        process.wait(timeout=5)
        usage = resource.getrusage(resource.RUSAGE_CHILDREN)
        output["child_user_cpu_seconds"] = round(usage.ru_utime, 3)
        output["child_system_cpu_seconds"] = round(usage.ru_stime, 3)
        print(json.dumps(output, indent=2))
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
