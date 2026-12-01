#!/usr/bin/env python3
"""Exercise manual and scheduled model probes with a fresh DATABASE_URL."""

import base64
import json
import os
import subprocess
import threading
from http.server import ThreadingHTTPServer

from gateway_smoke import Upstream, admin_http, eventually, http, port, setup_admin


class HealthUpstream(Upstream):
    seen = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        auth = self.headers.get("Authorization")
        self.seen.append((self.path, model, auth))
        if auth == "Bearer rejected-probe-key":
            self.send_json(401, {"error": {"message": "account denied"}})
        elif self.path == "/v1/responses":
            self.send_json(200, {"model": model, "status": "completed", "output": [
                {"type": "message", "content": [{"type": "output_text", "text": "OK"}]},
            ]})
        else:
            self.send_json(200, {"model": model, "choices": [{"message": {"content": "OK"}}]})


def main():
    assert os.environ.get("DATABASE_URL"), "use a fresh DATABASE_URL"
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), HealthUpstream)
    thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    thread.start()
    listen = f"127.0.0.1:{port()}"
    base = "http://" + listen
    secret = base64.urlsafe_b64encode(bytes(32)).decode().rstrip("=")
    env = {**os.environ, "RELAY_LISTEN": listen, "RELAY_SECRET": secret, "RELAY_ALLOW_HTTP": "1", "RUST_LOG": "error"}
    relay = subprocess.Popen([os.environ.get("RELAY_BIN", "target/debug/light-relay")], env=env)
    try:
        eventually(lambda: http(base, "/readyz")[0] == 200)
        auth = setup_admin(base)

        def admin(path, body=None, method=None, expected=200):
            status, _, payload = admin_http(base, path, auth, body, method)
            assert status == expected, (path, status, payload)
            return payload

        channel = admin("/channels", {
            "name": "Fixture", "base_url": f"http://127.0.0.1:{upstream.server_port}/v1", "key": "primary-probe-key",
            "upstream_keys": [{"name": "Rejected", "key": "rejected-probe-key"}],
        }, expected=201)
        secondary = channel["upstream_keys"][0]["id"]
        model = admin("/models", {
            "model": "fixture", "upstream_model": "native-a", "channel_id": channel["id"],
        }, expected=201)
        wildcard = admin("/models", {
            "model": "public-*", "upstream_model": "native-*", "channel_id": channel["id"], "apis": ["chat"],
        }, expected=201)
        assert not admin("/health?probes=1")["probes"]
        payload = {"route_id": model["id"], "api": "chat", "upstream_key_id": channel["id"]}
        status, _, _ = admin_http(base, "/health/probes", {"Cookie": auth["Cookie"]}, payload)
        assert status == 403 and not HealthUpstream.seen

        def probe(route, api, key, public_model=None):
            body = {"route_id": route["id"], "api": api, "upstream_key_id": key}
            if public_model is not None:
                body["model"] = public_model
            return admin("/health/probes", body)

        primary = probe(model, "chat", channel["id"])
        rejected = probe(model, "chat", secondary)
        responses = probe(model, "responses", channel["id"])
        assert primary["ok"] and responses["ok"] and not rejected["ok"], (primary, rejected, responses)
        assert rejected["status"] == 401 and rejected["upstream_key_id"] == secondary
        assert "rejected-probe-key" not in json.dumps(rejected)
        assert probe(wildcard, "chat", channel["id"], "public-variant")["model"] == "native-variant"
        assert HealthUpstream.seen == [
            ("/v1/chat/completions", "native-a", "Bearer primary-probe-key"),
            ("/v1/chat/completions", "native-a", "Bearer rejected-probe-key"),
            ("/v1/responses", "native-a", "Bearer primary-probe-key"),
            ("/v1/chat/completions", "native-variant", "Bearer primary-probe-key"),
        ]

        for route, api, key, concrete in [
            (wildcard, "chat", channel["id"], None),
            (wildcard, "chat", channel["id"], "different-variant"),
            (wildcard, "responses", channel["id"], "public-variant"),
            (model, "chat", "unknown-key", None),
        ]:
            body = {"route_id": route["id"], "api": api, "upstream_key_id": key}
            if concrete is not None:
                body["model"] = concrete
            status, _, _ = admin_http(base, "/health/probes", auth, body)
            assert 400 <= status < 500, status
        assert len(HealthUpstream.seen) == 4

        health = admin("/health?probes=1")
        assert len(health["probes"]) == 4 and all(sample["source"] == "manual" for sample in health["probes"])
        assert not health["routing"]["channels"][channel["id"]]["upstream_keys"][secondary]["quarantined"]
        admin(f"/channels/{channel['id']}", {"key": "rotated-probe-key"}, "PUT")
        after_rotation = admin("/health?probes=1")["probes"]
        assert [sample["upstream_key_id"] for sample in after_rotation] == [secondary], after_rotation

        offline = admin("/channels", {
            "name": "Catalog only", "base_url": f"http://127.0.0.1:{upstream.server_port}/v1", "key": "rejected-probe-key",
        }, expected=201)
        [catalog] = admin("/channels/test-batch", {"channel_ids": [offline["id"]], "mode": "catalog"})["results"]
        [inference] = admin("/channels/test-batch", {
            "channel_ids": [offline["id"]], "mode": "probe", "model": "native-a",
        })["results"]
        assert catalog["ok"] and not inference["ok"], (catalog, inference)

        admin("/settings", {"probe_interval_secs": 1}, "PUT")
        automatic = eventually(lambda: [sample for sample in admin("/health?probes=1")["probes"] if sample["source"] == "automatic"])
        assert all(sample["model"] == "native-a" for sample in automatic), automatic
        print("Model health passed: exact protocol and key, wildcard resolution, shared history, rotation, and scheduled inference")
    finally:
        relay.terminate()
        relay.wait(timeout=5)
        upstream.shutdown()
        upstream.server_close()


if __name__ == "__main__":
    main()
