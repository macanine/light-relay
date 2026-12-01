#!/usr/bin/env python3
"""Run against an isolated DATABASE_URL and a built light-relay binary."""
import base64
import collections
import http.client as http_client
import json
import os
import secrets
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    seen = []
    catalog_requests = []
    disconnected = threading.Event()
    go_session = None

    def log_message(self, *_):
        pass

    def send_json(self, status, data):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.catalog_requests.append((self.path, self.headers.get("Authorization")))
        if self.path == "/inference/go/v1/models":
            base = f"http://127.0.0.1:{self.server.server_port}/inference/go"
            self.send_json(200, {"object": "list", "data": [{"id": "go-chat", "type": "chat",
                "api": {"chat-completions": {"base_url": base + "/openai/v1"}}},
                {"id": "go-response", "type": "chat", "api": {"responses": {"base_url": base + "/openai/v1"}}}]})
            return
        self.send_json(200, {"object": "list", "data": [{"id": "native-a"}, {"id": "native-b"}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        text = body.get("input") or body["messages"][-1]["content"]
        self.seen.append((self.path, model, text, self.headers.get("Authorization")))
        if self.path.startswith("/inference/go/"):
            type(self).go_session = self.headers.get("x-opencode-session")
        if text == "throttle" and model == "native-a":
            self.send_json(429, {"error": {"message": "rate limited", "type": "rate_limit_error"}})
            return
        if text == "server-error" and model == "native-a":
            self.send_json(500, {"error": {"message": "upstream failed"}})
            return
        if text in ("generic-unavailable", "overload") and model == "native-a":
            error = {"message": "service unavailable", "type": "service_unavailable_error"}
            if text == "overload":
                error["code"] = "server_is_overloaded"
            self.send_json(503, {"error": error})
            return
        if self.path == "/v1/responses":
            usage = {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12, "input_tokens_details": {"cached_tokens": 4}}
            response = {"id": "resp_native_" + model, "object": "response", "model": model,
                        "status": "completed", "output": [], "usage": usage}
            if not body.get("stream"):
                self.send_json(200, response)
                return
            frames = [self.event("response.created", {"response": dict(response, status="in_progress", usage=None)}, 0),
                      self.event("response.output_text.delta", {"item_id": "item_1", "delta": "hi"}, 1),
                      self.event("response.completed", {"response": response}, 2)]
        else:
            usage = {"prompt_tokens": 8, "completion_tokens": 2, "total_tokens": 10, "prompt_tokens_details": {"cached_tokens": 3}}
            if not body.get("stream"):
                self.send_json(200, {"id": "chat_1", "object": "chat.completion", "model": model,
                                     "choices": [{"message": {"role": "assistant", "content": "hi"}}], "usage": usage})
                return
            frames = [b": keep-alive\r\n\r\n", self.data({"id": "chat_1", "model": model,
                       "choices": [{"delta": {"content": "hi"}}]}),
                      self.data({"id": "chat_1", "model": model, "choices": [], "usage": usage}), b"data: [DONE]\r\n\r\n"]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            if text in ("cut", "cancel"):
                for frame in frames[:2]:
                    self.chunk(frame)
                if text == "cancel":
                    for _ in range(200):
                        time.sleep(0.01)
                        self.chunk(b": pending\n\n")
                self.close_connection = True
                return
            for frame in frames:
                self.chunk(frame[:7])
                self.chunk(frame[7:])
            self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            self.disconnected.set()

    def chunk(self, data):
        self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
        self.wfile.flush()

    @staticmethod
    def data(value):
        return b"data: " + json.dumps(value).encode() + b"\r\n\r\n"

    @classmethod
    def event(cls, kind, value, seq):
        return f"event: {kind}\r\n".encode() + cls.data(dict(value, type=kind, sequence_number=seq))


def port():
    with socket.socket() as address:
        address.bind(("127.0.0.1", 0))
        return address.getsockname()[1]


def http(base, path, token=None, data=None, method=None, extra_headers=None):
    headers = {"Content-Type": "application/json", **(extra_headers or {})}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(base + path, None if data is None else json.dumps(data).encode(), headers, method=method)
    try:
        response = urllib.request.urlopen(request, timeout=5)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        payload = response.read()
        if response.headers.get_content_type() == "application/json" and payload:
            payload = json.loads(payload)
        return response.status, response.headers, payload


TEST_ADMIN_PASSWORD = "Smoke test password 247"


def admin_http(base, path, auth=None, data=None, method=None):
    return http(base, "/admin/v1" + path, data=data, method=method, extra_headers=auth)


def auth_headers(headers, payload):
    return {"Cookie": headers["Set-Cookie"].split(";", 1)[0], "X-CSRF-Token": payload["csrf"]}


def setup_admin(base):
    status, headers, payload = admin_http(base, "/login", data={"password": TEST_ADMIN_PASSWORD})
    if status == 200:
        return auth_headers(headers, payload)
    status, headers, payload = admin_http(base, "/login", data={"password": "123456"})
    assert status == 200 and payload["must_change_password"], "use an isolated test database"
    status, headers, payload = admin_http(base, "/password", auth_headers(headers, payload),
                                         {"current_password": "123456", "new_password": TEST_ADMIN_PASSWORD}, "PUT")
    assert status == 200 and not payload["must_change_password"]
    return auth_headers(headers, payload)


def eventually(call):
    deadline = time.monotonic() + 7
    while time.monotonic() < deadline:
        try:
            result = call()
            if result:
                return result
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.025)
    raise AssertionError("state did not converge before deadline")


def run():
    assert os.environ.get("DATABASE_URL"), "use an isolated test database"
    fixture = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    secret = os.environ.get("SMOKE_RELAY_SECRET") or base64.urlsafe_b64encode(bytes(32)).decode().rstrip("=")
    public = "fixture-" + secrets.token_hex(4)
    processes = []

    def start():
        address = f"127.0.0.1:{port()}"
        process = subprocess.Popen([os.environ.get("RELAY_BIN", "target/debug/light-relay")], env={
            **os.environ, "RELAY_LISTEN": address, "RELAY_SECRET": secret,
            "RELAY_ALLOW_HTTP": "1", "RUST_LOG": "error",
        })
        processes.append(process)
        base = "http://" + address
        eventually(lambda: process.poll() is None and http(base, "/readyz")[0] == 200)
        return base

    try:
        a, b = start(), start()

        status, headers, payload = admin_http(a, "/login", data={"password": "123456"})
        assert status == 200 and payload["must_change_password"], "smoke test requires a fresh database"
        initial = auth_headers(headers, payload)
        assert admin_http(b, "/session", initial)[2]["must_change_password"]
        assert admin_http(a, "/channels", initial)[0] == 403
        assert http(a, "/admin/v1/channels", "123456")[0] == 401
        assert admin_http(a, "/login", data={"token": "123456"})[0] == 422
        change = {"current_password": "123456", "new_password": TEST_ADMIN_PASSWORD}
        assert admin_http(a, "/password", {"Cookie": initial["Cookie"]}, change, "PUT")[0] == 403
        assert admin_http(a, "/password", initial, dict(change, current_password="wrong"), "PUT")[0] == 403
        status, headers, payload = admin_http(a, "/password", initial, change, "PUT")
        assert status == 200 and payload["authenticated"] and not payload["must_change_password"]
        auth = auth_headers(headers, payload)
        assert auth["Cookie"] != initial["Cookie"] and admin_http(b, "/channels", initial)[0] == 401
        assert admin_http(b, "/channels", auth)[0] == 200
        restarted = start()
        assert admin_http(restarted, "/login", data={"password": "123456"})[0] == 401
        assert admin_http(restarted, "/login", data={"password": TEST_ADMIN_PASSWORD})[0] == 200
        assert admin_http(restarted, "/channels", auth)[0] == 200

        def admin(path, data=None, method=None):
            status, _, result = admin_http(a, path, auth, data, method)
            assert 200 <= status < 300, (path, status, result)
            return result

        channels = []
        for priority, suffix in [(20, "a"), (10, "b")]:
            channel = admin("/channels", {"name": f"{public}-{suffix}", "provider": "openai",
                "base_url": f"http://127.0.0.1:{fixture.server_port}/v1", "key": "fixture-secret",
                "priority": priority, "max_concurrency": 3})
            assert "key" not in channel
            channel_id = channel["id"]
            channels.append(channel_id)
            admin("/models", {"model": public, "upstream_model": "native-" + suffix,
                "channel_id": channel_id, "apis": ["chat", "responses"]})
        key = admin("/keys", {"name": public, "models": [public]})["key"]
        assert all("key" not in row for row in admin("/keys"))
        assert http(a, "/v1/models")[0] == 401
        eventually(lambda: http(b, "/v1/models", key)[2].get("data") == [{"id": public, "object": "model", "created": 0, "owned_by": "light-relay"}])

        def chat(text, stream=False):
            return {"model": public, "messages": [{"role": "user", "content": text}], "stream": stream,
                    "stream_options": {"include_usage": True} if stream else None}

        def request_chat(text, expected_models, session_headers=None, instance=a):
            count = len(Upstream.seen)
            result = http(instance, "/v1/chat/completions", key, chat(text), extra_headers=session_headers)
            assert [record[1] for record in Upstream.seen[count:]] == expected_models, (text, result)
            return result

        def request_log(headers):
            rid = headers["x-gateway-request-id"]
            return eventually(lambda: result[2] if (result := admin_http(a, f"/logs/{rid}", auth))[0] == 200 else None)

        def primary_available():
            count = len(Upstream.seen)
            status, _, _ = http(a, "/v1/chat/completions", key, chat("primary availability probe"))
            assert status == 200
            return [record[1] for record in Upstream.seen[count:]] == ["native-a"]

        status, _, completion = http(a, "/v1/chat/completions", key, chat("hello"))
        assert status == 200 and completion["model"] == public and Upstream.seen[-1][1:] == ("native-a", "hello", "Bearer fixture-secret")
        status, _, stream = http(a, "/v1/chat/completions", key, chat("chat stream", True))
        assert status == 200 and stream.startswith(b": keep-alive\r\n\r\n") and stream.endswith(b"data: [DONE]\r\n\r\n") and public.encode() in stream
        status, _, stream = http(a, "/v1/responses", key, {"model": public, "input": "first", "stream": True})
        assert status == 200 and b"event: response.completed" in stream and b"[DONE]" not in stream and public.encode() in stream
        status, _, response = http(b, "/v1/responses", key, {"model": public, "input": "continue", "previous_response_id": "resp_native_native-a"})
        assert status == 200 and response["model"] == public and Upstream.seen[-1][1] == "native-a"
        assert http(b, "/v1/responses", key, {"model": public, "input": "continue", "previous_response_id": "unknown"})[0] == 400

        request = urllib.request.Request(a + "/v1/chat/completions", json.dumps(chat("cancel", True)).encode(),
                                         {"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=5) as response:
            assert response.read(16) == b": keep-alive\r\n\r\n"
        assert Upstream.disconnected.wait(3), "upstream connection survived downstream cancellation"

        # Both error responses can arrive after the upstream accepts a generation.
        status, _, payload = request_chat("server-error", ["native-a"])
        assert status == 500 and payload["error"]["message"] == "upstream failed"
        assert request_chat("after server error", ["native-a"])[0] == 200
        status, _, payload = request_chat("generic-unavailable", ["native-a"])
        assert status == 503 and payload["error"] == {
            "message": "service unavailable", "type": "service_unavailable_error",
        }
        assert request_chat("after generic unavailable", ["native-a"])[0] == 200

        count = len(Upstream.seen)
        try:
            http(a, "/v1/chat/completions", key, chat("cut", True))
        except (http_client.IncompleteRead, ConnectionError):
            pass
        else:
            raise AssertionError("truncated upstream was reported as a clean HTTP response")
        assert len(Upstream.seen) == count + 1

        status, headers, _ = request_chat("overload", ["native-a", "native-b"])
        assert status == 200
        log = request_log(headers)
        assert log["retries"] == 1 and log["attempts"][0]["reason"] == "upstream_overloaded"
        assert log["attempts"][0]["status"] == 503 and not log["attempts"][0]["possibly_billed"]
        eventually(primary_available)

        session_headers = {"X-Session-Id": public + "-migration"}
        assert admin("/settings")["session_ttl_secs"] == 0
        before = int(time.time())
        status, headers, _ = request_chat("prime migration session", ["native-a"], session_headers)
        assert status == 200
        after = int(time.time())
        session_id = request_log(headers)["session_digest"]
        binding, = admin(f"/sessions?session_id={session_id}")
        assert binding["channel_id"] == channels[0]
        assert before + 600 <= binding["expires_at"] <= after + 600, binding

        status, headers, _ = request_chat("throttle", ["native-a", "native-b"], session_headers)
        assert status == 200
        log = request_log(headers)
        assert log["model"] == public and log["retries"] == 1 and log["usage"]["cached_tokens"] == 3
        rid = headers["x-gateway-request-id"]
        history = eventually(lambda: (rows := admin(f"/routing/history?request_id={rid}")) and rows)
        assert any(row["stage"] == "failover" for row in history)
        binding, = admin(f"/sessions?session_id={session_id}")
        assert binding["channel_id"] == channels[1]
        eventually(primary_available)
        assert request_chat("after priority returns", ["native-b"], session_headers)[0] == 200
        assert request_chat("migration across instances", ["native-b"], session_headers, instance=b)[0] == 200

        count = len(Upstream.seen)
        status, _, payload = http(a, "/v1/responses", key, {
            "model": public, "input": "throttle", "previous_response_id": "resp_native_native-a",
        })
        assert status == 429 and payload["error"]["type"] == "rate_limit_error"
        assert [record[:2] for record in Upstream.seen[count:]] == [("/v1/responses", "native-a")]

        connect_model = public + "-connect"
        # Releasing the port makes TCP refuse the connection on macOS and Linux.
        refused_port = port()
        dead = admin("/channels", {"name": connect_model, "provider": "openai",
            "base_url": f"http://127.0.0.1:{refused_port}/v1", "key": "fixture-secret",
            "priority": 20})
        for channel_id, model in [(dead["id"], "dead-upstream"), (channels[1], "native-b")]:
            admin("/models", {"model": connect_model, "upstream_model": model,
                "channel_id": channel_id, "apis": ["chat"]})
        connect_key = admin("/keys", {"name": connect_model, "models": [connect_model]})["key"]
        count = len(Upstream.seen)
        status, headers, _ = http(a, "/v1/chat/completions", connect_key,
                                  dict(chat("connect failure"), model=connect_model))
        assert status == 200
        assert [record[1] for record in Upstream.seen[count:]] == ["native-b"]
        log = request_log(headers)
        assert [attempt["channel_id"] for attempt in log["attempts"]] == [dead["id"], channels[1]]
        attempt = log["attempts"][0]
        assert attempt["reason"] == "connect_failure" and attempt["status"] is None
        assert not attempt["possibly_billed"] and log["retries"] == 1

        pool_model, only_a = public + "-pool", public + "-only-a"
        third = admin("/channels", {"name": public + "-c", "provider": "openai",
            "base_url": f"http://127.0.0.1:{fixture.server_port}/v1", "key": "fixture-secret",
            "priority": 20, "weight": 1})
        for channel_id, model in [(channels[0], "native-a"), (third["id"], "native-c")]:
            admin("/models", {"model": pool_model, "upstream_model": model,
                "channel_id": channel_id, "apis": ["chat"], "priority": 20, "weight": 1})
        admin("/models", {"model": only_a, "upstream_model": "native-a",
            "channel_id": channels[0], "apis": ["chat"]})
        scoped = admin("/keys", {"name": pool_model, "models": [only_a, pool_model],
            "channel_ids": [channels[0], third["id"]]})
        assert scoped["channel_ids"] == sorted([channels[0], third["id"]])
        # The earlier hard-bound 429 leaves native-a throttled for its Retry-After window.
        eventually(primary_available)
        seen = collections.Counter()
        for index in range(18):
            status, _, body = http(a, "/v1/chat/completions", scoped["key"],
                dict(chat(f"pool request {index}"), model=pool_model))
            assert status == 200 and body["model"] == pool_model
            seen[Upstream.seen[-1][1]] += 1
        assert set(seen) == {"native-a", "native-c"}, seen
        narrow = admin("/keys", {"name": pool_model + "-narrow", "models": [only_a, pool_model],
            "channel_ids": [third["id"]]})["key"]
        count = len(Upstream.seen)
        for index in range(6):
            status, _, _ = http(a, "/v1/chat/completions", narrow,
                dict(chat(f"narrow request {index}"), model=pool_model))
            assert status == 200
        assert {record[1] for record in Upstream.seen[count:]} == {"native-c"}
        assert [row["id"] for row in http(a, "/v1/models", narrow)[2]["data"]] == [pool_model]
        assert admin_http(a, "/keys", auth, {"name": "invalid scope", "models": [pool_model],
            "channel_ids": ["missing-channel"]})[0] == 400

        draft = {"provider": "opencode_go", "base_url": f"http://127.0.0.1:{fixture.server_port}/inference/go"}
        expected_models = {"go-chat", "go-response"}
        before = admin("/channels")
        query_models = dict(draft, key="fixture-draft-secret")
        assert admin_http(a, "/channel-models", {"Cookie": auth["Cookie"]}, query_models)[0] == 403
        assert set(admin("/channel-models", query_models)["models"]) == expected_models
        assert Upstream.catalog_requests[-1] == ("/inference/go/v1/models", "Bearer fixture-draft-secret")
        assert admin("/channels") == before

        go = admin("/channels", {"name": public + "-go", "provider": "opencode_go",
            "base_url": f"http://127.0.0.1:{fixture.server_port}/inference/go", "key": "fixture-go-secret"})
        saved_query = dict(draft, channel_id=go["id"])
        assert set(admin("/channel-models", saved_query)["models"]) == expected_models
        assert Upstream.catalog_requests[-1] == ("/inference/go/v1/models", "Bearer fixture-go-secret")
        assert next(channel for channel in admin("/channels") if channel["id"] == go["id"])["catalog"] == []
        request_count = len(Upstream.catalog_requests)
        assert admin_http(a, "/channel-models", auth, dict(saved_query, base_url=draft["base_url"] + "/other"))[0] == 400
        assert len(Upstream.catalog_requests) == request_count
        catalog = admin(f'/channels/{go["id"]}/models/refresh', {})["catalog"]
        assert {item["id"] for item in catalog} == {"go-chat", "go-response"}
        admin("/models", {"model": public + "-go", "upstream_model": "go-chat", "channel_id": go["id"], "apis": ["chat"]})
        go_key = admin("/keys", {"name": public + "-go", "models": [public + "-go"]})["key"]
        assert http(a, "/v1/chat/completions", go_key, dict(chat("Go"), model=public + "-go"))[0] == 200
        assert Upstream.seen[-1] == ("/inference/go/openai/v1/chat/completions", "go-chat", "Go", "Bearer fixture-go-secret")
        assert Upstream.go_session

        deepseek = admin("/channels", {"name": public + "-ds", "provider": "deepseek",
            "base_url": f"http://127.0.0.1:{fixture.server_port}", "key": "fixture-ds-secret"})
        admin("/models", {"model": public + "-ds", "upstream_model": "deepseek-flash", "channel_id": deepseek["id"], "apis": ["responses"]})
        ds_key = admin("/keys", {"name": public + "-ds", "models": [public + "-ds"]})["key"]
        count = len(Upstream.seen)
        assert http(a, "/v1/responses", ds_key, {"model": public + "-ds", "input": "hello", "store": True})[0] == 400
        assert len(Upstream.seen) == count
        assert admin_http(b, "/logout", auth, method="POST")[0] == 204
        assert admin_http(a, "/channels", auth)[0] == 401
        print("Gateway smoke passed: password setup, cross-instance revocation, both protocols, cancellation, safe failover, session migration and TTL, Go and DeepSeek contracts")
    finally:
        for process in processes:
            process.terminate()
        for process in processes:
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        fixture.shutdown()
        fixture.server_close()


if __name__ == "__main__":
    run()
