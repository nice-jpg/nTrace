import io
import json
from urllib.error import HTTPError

from fastapi.testclient import TestClient

from nTrace.client import NTraceClient
from nTrace.diagnostics import response_detail
from nTrace.server import create_app
from nTrace.tests.test_storage import event


def test_client_records_safe_response(monkeypatch, caplog):
    body = json.dumps({"detail": [{"loc": ["body", "sender"], "type": "literal_error",
                                  "input": "secret", "msg": "secret"}]}).encode()
    streams = []

    def reject(*args, **kwargs):
        stream = io.BytesIO(body)
        streams.append(stream)
        raise HTTPError("http://localhost", 422, "secret", {}, stream)

    monkeypatch.setattr("nTrace.client.request.urlopen", reject)
    client = NTraceClient(max_retries=0)
    try:
        assert not client._post([event()])
        assert client.dropped_events == 1
        assert streams[0].closed
        assert "literal_error" in caplog.text
        assert '"sender": "host"' in caplog.text
        assert "secret" not in caplog.text
    finally:
        client.close()


def test_bounded_and_unstructured_response():
    for body in (b"secret" * 10000, b"<html>secret</html>"):
        stream = io.BytesIO(body)
        error = HTTPError("http://localhost", 502, "secret", {}, stream)
        result = response_detail(error)
        assert stream.tell() <= 8193
        assert "secret" not in json.dumps(result)
        error.close()


def test_server_validation_logs_without_input(tmp_path, caplog):
    app = create_app(database_path=tmp_path / "trace.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as api:
        response = api.post("/api/v1/events", json=event(sender="secret"))
        assert response.status_code == 422
        assert "literal_error" in caplog.text
        assert response.headers["x-ntrace-request-id"] in caplog.text
        assert "secret" not in caplog.text + response.text


def test_snapshot_error_includes_reason_and_stack(tmp_path, caplog):
    app = create_app(database_path=tmp_path / "trace.sqlite3", static_dir=tmp_path / "missing")
    with TestClient(app) as api:
        response = api.post("/api/v1/snapshot-events", json={
            "snapshot_version": 1, "events": [event()], "objects": {"wrong": "secret"},
        })
        assert response.status_code == 422
        assert response.json()["detail"]["reason"] == "Snapshot content hash mismatch"
        assert "put_snapshot_events" in caplog.text
        assert "snapshot_count=1" in caplog.text
        assert "secret" not in caplog.text + response.text
