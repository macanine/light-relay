#!/usr/bin/env python3
"""Verify upstream key selection against a fresh, isolated DATABASE_URL."""

import base64
import json
import os
import subprocess
import threading
from http.server import ThreadingHTTPServer

from gateway_smoke import Upstream, admin_http, eventually, http, port, setup_admin


class KeyUpstream(Upstream):
    seen = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        key = self.headers["Authorization"].removeprefix("Bearer ")
        self.seen.append(key)
        if self.path.endswith("/responses"):
            self.send_json(200, {"id": f"resp_{key}", "object": "response", "model": body["model"],
                                 "status": "completed", "output": []})
        elif body["messages"][-1]["content"] == "key-local rejection" and key == "secondary":
            self.send_json(401, {"error": {"message": "invalid key"}})
        else:
            self.send_json(200, {"model": body["model"], "choices": [{"message": {"content": "hi"}}]})


def main():
    assert os.environ.get("DATABASE_URL"), "use a fresh, isolated DATABASE_URL"
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), KeyUpstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port()}"
    secret = base64.urlsafe_b64encode(bytes(32)).decode().rstrip("=")
    relay_env = {**os.environ, "RELAY_LISTEN": base.removeprefix("http://"),
                 "RELAY_SECRET": secret, "RELAY_ALLOW_HTTP": "1", "RUST_LOG": "error"}
    binary = os.environ.get("RELAY_BIN", "target/debug/light-relay")

    def start():
        return subprocess.Popen([binary], env=relay_env)

    def stop(process):
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    relay = start()
    try:
        eventually(lambda: http(base, "/readyz")[0] == 200)
        auth = setup_admin(base)

        def admin(path, body=None, method=None, expected=200):
            status, _, result = admin_http(base, path, auth, body, method)
            assert status == expected, (path, status, result)
            return result

        channel = admin("/channels", {
            "name": "Two-key upstream", "base_url": f"http://127.0.0.1:{upstream.server_port}/v1",
            "key": "primary", "upstream_keys": [{"name": "Second", "key": "secondary"}],
        }, expected=201)
        secondary, = channel["upstream_keys"]
        assert secondary == {"id": secondary["id"], "name": "Second"}
        assert "key" not in channel
        admin("/models", {"model": "pool", "upstream_model": "native", "channel_id": channel["id"]}, expected=201)
        key = admin("/keys", {"name": "gateway client", "models": ["pool"]}, expected=201)

        def chat(messages, session=None):
            headers = {"X-Session-Id": session} if session else None
            status, _, response = http(base, "/v1/chat/completions", key["key"], {
                "model": "pool", "messages": [{"role": "user", "content": text} for text in messages],
            }, extra_headers=headers)
            assert status == 200 and response["model"] == "pool", response

        def response(previous=None, expected=200):
            body = {"model": "pool", "input": "hello"}
            if previous:
                body["previous_response_id"] = previous
            status, _, payload = http(base, "/v1/responses", key["key"], body)
            assert status == expected, payload
            return payload

        for text in ("first cold", "second prefix", "third cold"):
            chat([text], "session-second" if text == "second prefix" else None)
        assert KeyUpstream.seen == ["primary", "secondary", "primary"]
        chat(["new request"], "session-second")
        chat(["first cold", "prefix branch"])
        assert KeyUpstream.seen[-2:] == ["secondary", "primary"]

        admin("/resource-bindings", {"key_id": key["id"], "channel_id": channel["id"],
                                     "upstream_key_id": secondary["id"], "kind": "response", "raw_id": "existing"}, expected=201)
        assert response("existing")["id"] == "resp_secondary"
        assert KeyUpstream.seen[-1] == "secondary"
        stop(relay)
        relay = start()
        eventually(lambda: http(base, "/readyz")[0] == 200)
        chat(["after restart"], "session-second")
        chat(["first cold", "after restart"])
        assert response("resp_secondary")["id"] == "resp_secondary"
        assert KeyUpstream.seen[-3:] == ["secondary", "primary", "secondary"]

        chat(["key-local rejection"], "session-second")
        assert KeyUpstream.seen[-2:] == ["secondary", "primary"]
        chat(["after credential failure"], "session-second")
        assert KeyUpstream.seen[-1] == "primary"
        count = len(KeyUpstream.seen)
        response("resp_secondary", expected=503)
        assert len(KeyUpstream.seen) == count, "hard-bound resources must stay on the owning key"

        admin(f"/channels/{channel['id']}", {"upstream_keys": []}, "PUT")
        response("existing", expected=503)
        assert len(KeyUpstream.seen) == count, "removed credentials must not resolve stored bindings"
        print("Upstream keys passed: rotation, session and prefix affinity, restart, 401 failover and hard bindings")
    finally:
        stop(relay)
        upstream.shutdown()
        upstream.server_close()


if __name__ == "__main__":
    main()
