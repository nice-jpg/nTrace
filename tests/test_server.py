from __future__ import annotations

import gzip
import json
import sqlite3

from fastapi.testclient import TestClient

from nTrace.server import create_app
from nTrace.snapshots import encode_events
from nTrace.tests.test_storage import event


def test_host_end_batch_upgrades_legacy_state_windows(tmp_path):
    database = tmp_path / "legacy.sqlite3"
    with sqlite3.connect(database) as connection:
        connection.executescript("""
            CREATE TABLE middleware_state_windows (
                trace_id INTEGER, host_span_id INTEGER, agent_id INTEGER, revision INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(trace_id, host_span_id)
            );
            CREATE TABLE middleware_state_commits (
                observation_id INTEGER PRIMARY KEY, trace_id INTEGER, host_span_id INTEGER,
                sequence INTEGER, metadata TEXT, change_count INTEGER
            );
            CREATE TABLE middleware_state_changes (
                observation_id INTEGER, ordinal INTEGER, path TEXT, operation TEXT, before_ref TEXT, after_ref TEXT,
                PRIMARY KEY(observation_id, ordinal)
            );
            INSERT INTO middleware_state_windows VALUES (101, 201, 1, 3);
            INSERT INTO middleware_state_commits VALUES (301, 101, 201, 1, '{}', 1);
            INSERT INTO middleware_state_changes VALUES (301, 0, '/legacy', 'new', NULL, NULL);
        """)
    app = create_app(database_path=database, static_dir=tmp_path / "missing")
    end = event("end", data={"state_window_status": "complete", "state": {"probe": 1}})
    model = event(sender="llm", span_id=202, parent_span_id=201)
    events, objects = encode_events([end, model])
    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.post("/api/v1/snapshot-events", json={
            "snapshot_version": 1, "events": events, "objects": objects,
        })
        assert response.status_code == 200, response.text
        window = client.get("/api/v1/traces/101/spans/201/state-commits").json()
        assert window["status"] == "complete"
        assert window["revision"] == 4
        changes = client.get("/api/v1/traces/101/state-commits/301/changes")
        assert changes.json()["items"][0]["path"] == "/legacy"


def test_sqlite_upload_error_returns_sanitized_request_id(tmp_path, monkeypatch, caplog):
    def reject(*args):
        raise sqlite3.OperationalError("private database context")

    monkeypatch.setattr("nTrace.storage.TraceStorage.put_events", reject)
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        response = client.post("/api/v1/events", json=event())
    assert response.status_code == 500
    request_id = response.headers["X-NTrace-Request-ID"]
    assert response.json()["detail"] == {"request_id": request_id, "error_type": "OperationalError"}
    assert request_id in caplog.text
    assert "private database context" not in response.text + caplog.text


def test_time_range_endpoints_validate_bounds(tmp_path):
    app = create_app(database_path=tmp_path / "range.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        assert client.post("/api/v1/events", json={"events": [event(), event("end")]}).status_code == 200
        result = client.get("/api/v1/traces/101/range-stats?start_ms=1767225600000&end_ms=1767225602000")
        assert result.status_code == 200
        assert result.json()["spanCount"] == 1
        assert result.json()["durationMs"] == 2000
        assert client.get("/api/v1/traces/101/range-stats?start_ms=2&end_ms=1").status_code == 422
        assert client.get("/api/v1/traces/101/range-stats?start_ms=nan&end_ms=1").status_code == 422
        assert client.get("/api/v1/traces/101/agents/1/token-stats?start_ms=1").status_code == 422
        assert client.get("/api/v1/traces/999/range-stats?start_ms=0&end_ms=1").status_code == 404


def test_compressed_packets_validate_and_broadcast(tmp_path):
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    headers = {"Content-Type": "application/json", "Content-Encoding": "gzip"}
    packet = gzip.compress(json.dumps({"events": [event()]}).encode())
    with TestClient(app) as client:
        with client.websocket_connect("/api/v1/stream") as websocket:
            websocket.receive_json()
            response = client.post("/api/v1/events", content=packet, headers=headers)
            assert response.json() == {"accepted": 1, "stored": 1}
            assert websocket.receive_json()["event"]["span_id"] == 201
        assert client.post("/api/v1/events", content=packet, headers=headers).json()["stored"] == 0
        invalid = gzip.compress(json.dumps(event(sender="invalid")).encode())
        assert client.post("/api/v1/events", content=invalid, headers=headers).status_code == 422
        assert client.post("/api/v1/events", content=b"bad gzip", headers=headers).status_code == 400
        assert client.post("/api/v1/events", content=packet[:-5], headers=headers).status_code == 400


def test_receiver_limits_compressed_and_decoded_bodies(tmp_path, monkeypatch):
    monkeypatch.setattr("nTrace.server.MAX_EVENT_BODY_BYTES", 1024)
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    body = json.dumps(event(user_inputs=["x" * 2000])).encode()
    with TestClient(app) as client:
        headers = {"Content-Type": "application/json", "Content-Encoding": "gzip"}
        assert client.post("/api/v1/events", content=gzip.compress(body), headers=headers).status_code == 413
        assert client.post("/api/v1/events", content=body, headers=headers).status_code == 413
        assert client.post("/api/v1/events", content=body,
                           headers={"Content-Type": "application/json"}).status_code == 413
        assert client.post("/api/v1/events", content=b"{}",
                           headers={"Content-Encoding": "br"}).status_code == 415
        assert client.get("/api/v1/traces").json()["traces"] == []


def test_api_persists_lists_and_streams_events(tmp_path) -> None:
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        with client.websocket_connect("/api/v1/stream") as websocket:
            assert websocket.receive_json()["kind"] == "stream.ready"
            response = client.post("/api/v1/events", json={"events": [event("start")]})
            assert response.status_code == 200
            assert response.json()["accepted"] == 1
            streamed = websocket.receive_json()
            assert streamed["kind"] == "event.created"
            assert streamed["event"]["span_id"] == 201

        traces = client.get("/api/v1/traces").json()["traces"]
        assert traces == [{"trace_id": 101, "display_name": None, "favorite": False}]
        detail = client.get("/api/v1/traces/101").json()
        assert detail["spans"][0]["running"] is True
        timeline = client.get("/api/v1/traces/101/timeline").json()
        assert "events" not in timeline
        assert "system_prompt" not in timeline["spans"][0]
        assert "token_usage" not in timeline["spans"][0]
        span = client.get("/api/v1/traces/101/spans/201").json()
        assert span["system_prompt"] == "system"
        span_details = client.get("/api/v1/traces/101/spans/201/details").json()
        assert span_details["system_prompt"] == "system"
        assert "user_inputs" not in span_details
        inputs = client.get("/api/v1/traces/101/spans/201/user-inputs?offset=0&limit=10").json()
        assert inputs == {
            "items": ["hello"],
            "offset": 0,
            "limit": 10,
            "total": 1,
            "has_more": False,
        }
        assert client.get("/api/v1/traces/999").status_code == 404
        assert client.get("/api/v1/traces/999/spans/201/details").status_code == 404
        assert client.get("/api/v1/traces/999/spans/201/user-inputs").status_code == 404
        stats = client.get("/api/v1/traces/101/agents/1/token-stats")
        assert stats.status_code == 200
        assert stats.json()["agentId"] == 1
        assert client.get("/api/v1/traces/101/agents/999/token-stats").status_code == 404


def test_api_deletes_trace_and_broadcasts_removal(tmp_path) -> None:
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        client.post("/api/v1/events", json=event("start"))
        with client.websocket_connect("/api/v1/stream") as websocket:
            websocket.receive_json()
            response = client.delete("/api/v1/traces/101")
            message = websocket.receive_json()

        assert response.status_code == 200
        assert response.json() == {"deleted": 101}
        assert message == {"kind": "trace.deleted", "trace_id": 101}
        assert client.get("/api/v1/traces/101").status_code == 404
        assert client.delete("/api/v1/traces/101").status_code == 404


def test_api_renames_and_moves_trace_to_favorites(tmp_path) -> None:
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        client.post("/api/v1/events", json=event("start"))
        with client.websocket_connect("/api/v1/stream") as websocket:
            websocket.receive_json()
            response = client.patch(
                "/api/v1/traces/101",
                json={"display_name": "  Login diagnosis  ", "favorite": True},
            )
            streamed = websocket.receive_json()

        assert response.status_code == 200
        assert response.json() == {
            "trace_id": 101,
            "display_name": "Login diagnosis",
            "favorite": True,
        }
        assert streamed == {"kind": "trace.updated", "trace": response.json()}
        assert client.get("/api/v1/traces").json()["traces"] == []
        assert client.get("/api/v1/traces?favorite=true").json()["traces"] == [response.json()]
        timeline = client.get("/api/v1/traces/101/timeline").json()
        assert timeline["display_name"] == "Login diagnosis"
        assert timeline["favorite"] is True
        assert client.patch("/api/v1/traces/101", json={"display_name": "  "}).status_code == 422
        assert client.patch("/api/v1/traces/101", json={}).status_code == 422


def test_api_accepts_single_event_and_validates_sender(tmp_path) -> None:
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        assert client.post("/api/v1/events", json=event("start")).status_code == 200
        invalid = event("start", sender="other")
        assert client.post("/api/v1/events", json=invalid).status_code == 422


def test_stream_broadcasts_server_inferred_child_context(tmp_path) -> None:
    app = create_app(database_path=tmp_path / "server.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as client:
        with client.websocket_connect("/api/v1/stream") as websocket:
            websocket.receive_json()
            client.post("/api/v1/events", json=event("start", trace_id=101, span_id=201))
            websocket.receive_json()
            client.post(
                "/api/v1/events",
                json=event(
                    "start",
                    trace_id=102,
                    span_id=301,
                    agent_name="collector",
                    timestamp="2026-01-01T00:00:01.000Z",
                ),
            )
            streamed = websocket.receive_json()["event"]

        assert streamed["trace_id"] == 101
        assert streamed["agent_id"] == 2
        assert streamed["parent_agent_id"] == 1
        assert streamed["parent_span_id"] == 201
        assert "data" not in streamed
        assert "token_usage" not in streamed
