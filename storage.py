"""SQLite persistence and span assembly for nTrace."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .snapshots import MissingSnapshot, digest, encode_events, resolve_event
from .state_storage import MiddlewareStateStore, validate_observation


def tool_display(event: dict[str, Any]) -> dict[str, Any]:
    if event.get("sender") != "tool":
        return {}
    calls = event.get("tools_called") or []
    data = event.get("data") or {}
    results = event.get("tool_call_results") or []
    failed = isinstance(data, dict) and bool(data.get("error_type") or data.get("error"))
    failed = failed or any(isinstance(result, dict) and (
        result.get("status") == "error" or result.get("is_error") is True
    ) for result in results)
    name = next((call.get("name") for call in calls if isinstance(call, dict) and call.get("name")), "")
    return {"tool_name": name, "tool_error": bool(failed)}


def _in_time_range(started: str, ended: str | None, start_ms: float | None, end_ms: float | None) -> bool:
    if start_ms is None or end_ms is None:
        return True
    start = datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp() * 1000
    end = datetime.fromisoformat(ended.replace("Z", "+00:00")).timestamp() * 1000 if ended else float("inf")
    return start <= end_ms and end >= start_ms


class TraceStorage:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._connection = sqlite3.connect(self.path, check_same_thread=False)
        self._connection.row_factory = sqlite3.Row
        with self._lock:
            self._connection.execute("PRAGMA journal_mode=WAL")
            self._connection.execute("PRAGMA foreign_keys=ON")
            self._create_schema()
            self.middleware_states = MiddlewareStateStore(self._connection)

    def close(self) -> None:
        with self._lock:
            self._connection.close()

    def _create_schema(self) -> None:
        self._connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS traces (
                trace_id INTEGER PRIMARY KEY,
                started_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'running',
                display_name TEXT,
                favorite INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS snapshots (
                snapshot_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS trace_snapshots (
                trace_id INTEGER NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
                snapshot_id TEXT NOT NULL REFERENCES snapshots(snapshot_id),
                PRIMARY KEY(trace_id, snapshot_id)
            );
            CREATE TABLE IF NOT EXISTS agents (
                trace_id INTEGER NOT NULL,
                agent_id INTEGER NOT NULL,
                parent_agent_id INTEGER,
                agent_name TEXT NOT NULL,
                activation_order INTEGER NOT NULL,
                first_seen_at TEXT NOT NULL,
                PRIMARY KEY (trace_id, agent_id),
                FOREIGN KEY (trace_id) REFERENCES traces(trace_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS events (
                trace_id INTEGER NOT NULL,
                span_id INTEGER NOT NULL,
                event_type TEXT NOT NULL CHECK(event_type IN ('start', 'end')),
                timestamp TEXT NOT NULL,
                sender TEXT NOT NULL CHECK(sender IN ('host', 'llm', 'tool')),
                agent_id INTEGER NOT NULL,
                parent_span_id INTEGER,
                parent_span_id_known INTEGER NOT NULL DEFAULT 1,
                token_usage_json TEXT NOT NULL DEFAULT '{}',
                token_usage_known INTEGER NOT NULL DEFAULT 1,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (trace_id, span_id, event_type),
                FOREIGN KEY (trace_id) REFERENCES traces(trace_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS trace_contexts (
                source_trace_id INTEGER PRIMARY KEY,
                root_trace_id INTEGER NOT NULL,
                parent_span_id INTEGER,
                parent_agent_id INTEGER,
                assigned_agent_id INTEGER NOT NULL,
                activation_order INTEGER NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS events_trace_time_idx ON events(trace_id, timestamp);
            CREATE INDEX IF NOT EXISTS agents_trace_order_idx ON agents(trace_id, activation_order);
            CREATE INDEX IF NOT EXISTS trace_contexts_root_idx ON trace_contexts(root_trace_id);
            CREATE INDEX IF NOT EXISTS traces_updated_idx ON traces(updated_at DESC);
            """
        )
        columns = {
            str(row["name"])
            for row in self._connection.execute("PRAGMA table_info(events)").fetchall()
        }
        if "parent_span_id" not in columns:
            self._connection.execute("ALTER TABLE events ADD COLUMN parent_span_id INTEGER")
        if "tool_display_json" not in columns:
            self._connection.execute("ALTER TABLE events ADD COLUMN tool_display_json TEXT")
        if "parent_span_id_known" not in columns:
            self._connection.execute(
                "ALTER TABLE events ADD COLUMN parent_span_id_known INTEGER NOT NULL DEFAULT 0"
            )
        if "token_usage_json" not in columns:
            self._connection.execute(
                "ALTER TABLE events ADD COLUMN token_usage_json TEXT NOT NULL DEFAULT '{}'"
            )
        if "token_usage_known" not in columns:
            self._connection.execute(
                "ALTER TABLE events ADD COLUMN token_usage_known INTEGER NOT NULL DEFAULT 0"
            )
        trace_columns = {
            str(row["name"])
            for row in self._connection.execute("PRAGMA table_info(traces)").fetchall()
        }
        if "display_name" not in trace_columns:
            self._connection.execute("ALTER TABLE traces ADD COLUMN display_name TEXT")
        if "favorite" not in trace_columns:
            self._connection.execute(
                "ALTER TABLE traces ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0"
            )
        self._connection.execute(
            """
            UPDATE events
            SET parent_span_id=json_extract(payload_json, '$.parent_span_id'),
                parent_span_id_known=1
            WHERE parent_span_id_known=0
            """
        )
        self._connection.execute(
            """
            UPDATE events
            SET token_usage_json=COALESCE(json_extract(payload_json, '$.token_usage'), '{}'),
                token_usage_known=1
            WHERE token_usage_known=0
            """
        )
        self._connection.commit()
        self._upgrade_tool_lane()

    def _upgrade_tool_lane(self) -> None:
        """SQLite cannot ALTER a CHECK constraint; copy atomically, preserving records/indexes."""
        schema = self._connection.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='events'"
        ).fetchone()[0]
        upgraded = re.sub(r"CHECK\s*\(\s*sender\s+IN\s*\(\s*'host'\s*,\s*'llm'\s*\)\s*\)",
                          "CHECK(sender IN ('host', 'llm', 'tool'))", schema, flags=re.IGNORECASE)
        if upgraded == schema:
            return
        indexes = self._connection.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='events' AND sql IS NOT NULL"
        ).fetchall()
        columns = ', '.join('"' + row['name'] + '"' for row in self._connection.execute('PRAGMA table_info(events)'))
        upgraded = re.sub(r'CREATE TABLE(?: IF NOT EXISTS)?\s+"?events"?',
                          'CREATE TABLE events_tool_migration', upgraded, count=1, flags=re.IGNORECASE)
        with self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self._connection.execute(upgraded)
            self._connection.execute(f"INSERT INTO events_tool_migration(rowid, {columns}) SELECT rowid, {columns} FROM events")
            self._connection.execute("DROP TABLE events")
            self._connection.execute("ALTER TABLE events_tool_migration RENAME TO events")
            for index in indexes:
                self._connection.execute(index[0])

    def put_events(self, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        stored: list[dict[str, Any]] = []
        with self._lock, self._connection:
            for raw_event in events:
                is_observation = isinstance(raw_event.get("data"), dict) and "middleware_state" in raw_event["data"]
                if is_observation:
                    validate_observation(raw_event)
                event = self._contextualize_event(raw_event)
                event.update(tool_display(event))
                trace_id = int(event["trace_id"])
                timestamp = str(event["timestamp"])
                self._connection.execute(
                    """
                    INSERT INTO traces(trace_id, started_at, updated_at, status)
                    VALUES (?, ?, ?, 'running')
                    ON CONFLICT(trace_id) DO UPDATE SET
                        status='running',
                        started_at=CASE
                            WHEN excluded.started_at < traces.started_at THEN excluded.started_at
                            ELSE traces.started_at
                        END,
                        updated_at=CASE
                            WHEN excluded.updated_at > traces.updated_at THEN excluded.updated_at
                            ELSE traces.updated_at
                        END
                    """,
                    (trace_id, timestamp, timestamp),
                )
                self._connection.execute(
                    """
                    INSERT INTO agents(
                        trace_id, agent_id, parent_agent_id, agent_name,
                        activation_order, first_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(trace_id, agent_id) DO UPDATE SET
                        parent_agent_id=excluded.parent_agent_id,
                        agent_name=excluded.agent_name,
                        activation_order=excluded.activation_order,
                        first_seen_at=CASE
                            WHEN excluded.first_seen_at < agents.first_seen_at THEN excluded.first_seen_at
                            ELSE agents.first_seen_at
                        END
                    """,
                    (
                        trace_id,
                        int(event["agent_id"]),
                        event.get("parent_agent_id"),
                        str(event.get("agent_name") or f"agent-{event['agent_id']}"),
                        int(event.get("activation_order") or event["agent_id"]),
                        timestamp,
                    ),
                )
                encoded, objects = encode_events([event])
                # Contextualization adds source_trace_id; retain the client's original
                # context root too, since successful delivery acknowledges that hash.
                _, source_objects = encode_events([raw_event])
                objects.update(source_objects)
                self._connection.executemany(
                    "INSERT OR IGNORE INTO snapshots VALUES (?, ?)",
                    [(key, json.dumps(value, ensure_ascii=False, separators=(",", ":")))
                     for key, value in objects.items()],
                )
                self._connection.executemany(
                    "INSERT OR IGNORE INTO trace_snapshots VALUES (?, ?)",
                    [(trace_id, key) for key in objects],
                )
                if is_observation:
                    notice = self.middleware_states.put(event)
                    if notice is not None:
                        stored.append(notice)
                    continue
                cursor = self._connection.execute(
                    """
                    INSERT INTO events(
                        trace_id, span_id, event_type, timestamp, sender, agent_id,
                        parent_span_id, parent_span_id_known,
                        token_usage_json, token_usage_known, payload_json, tool_display_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?)
                    ON CONFLICT(trace_id, span_id, event_type) DO NOTHING
                    """,
                    (
                        trace_id,
                        int(event["span_id"]),
                        str(event["type"]),
                        timestamp,
                        str(event["sender"]),
                        int(event["agent_id"]),
                        event.get("parent_span_id"),
                        json.dumps(event.get("token_usage") or {}, ensure_ascii=False, separators=(",", ":")),
                        json.dumps({**encoded[0], "_snapshot_version": 1}, ensure_ascii=False, separators=(",", ":")),
                        json.dumps(tool_display(event)),
                    ),
                )
                if cursor.rowcount:
                    stored.append(event)
                    data = event.get("data")
                    if event["sender"] == "host" and event["type"] == "end" and isinstance(data, dict):
                        status = data.get("state_window_status")
                        if status in ("complete", "terminal", "model_skipped"):
                            if isinstance(data.get("state"), dict):
                                self.middleware_states.commit_baseline(event)
                            stored.append(self.middleware_states.update_window(trace_id, event["span_id"],
                                                                             event["agent_id"], status))
        return stored

    def get_state_commits(self, trace_id: int, host_id: int, cursor: int, limit: int) -> dict:
        with self._lock:
            return self.middleware_states.commits(trace_id, host_id, cursor, limit)

    def get_state_changes(self, trace_id: int, observation_id: int, cursor: int, limit: int) -> dict | None:
        with self._lock:
            return self.middleware_states.changes(trace_id, observation_id, cursor, limit, self._snapshot)

    def get_state_observation(self, trace_id: int, host_id: int, observation_id: int) -> dict | None:
        with self._lock:
            return self.middleware_states.observation(trace_id, host_id, observation_id, self._snapshot)

    def get_state_value(self, trace_id: int, observation_id: int, ordinal: int, side: str) -> Any:
        with self._lock:
            return self.middleware_states.value(trace_id, observation_id, ordinal, side, self._snapshot)

    def _snapshot(self, key: str) -> Any:
        row = self._connection.execute("SELECT payload_json FROM snapshots WHERE snapshot_id=?", (key,)).fetchone()
        if row is None:
            raise MissingSnapshot("Referenced context snapshot is missing")
        return json.loads(row[0])

    def _read_payload(self, payload: str, fields: tuple[str, ...] | None = None) -> dict:
        event = json.loads(payload)
        version = event.pop("_snapshot_version", None)
        if fields is not None:
            event = {key: value for key, value in event.items() if key in fields}
        if version == 1:
            return resolve_event(event, self._snapshot)
        return event

    def put_snapshot_events(
        self, events: list[dict], objects: dict, validate: Callable[[dict], dict],
    ) -> list[dict]:
        with self._lock:
            for key, value in objects.items():
                if digest(value) != key:
                    raise ValueError("Snapshot content hash mismatch")

            def lookup(key: str) -> Any:
                return objects[key] if key in objects else self._snapshot(key)

            # Resolve and validate the entire batch before changing persistent state.
            resolved = [validate(resolve_event(event, lookup)) for event in events]
            return self.put_events(resolved)

    def _contextualize_event(self, raw_event: dict[str, Any]) -> dict[str, Any]:
        """Map an agent-local trace into the active server-side invocation tree."""

        source_trace_id = int(raw_event["trace_id"])
        timestamp = str(raw_event["timestamp"])
        context = self._connection.execute(
            """
            SELECT root_trace_id, parent_span_id, parent_agent_id,
                   assigned_agent_id, activation_order
            FROM trace_contexts WHERE source_trace_id=?
            """,
            (source_trace_id,),
        ).fetchone()
        if context is None:
            raw_data = raw_event.get("data")
            starts_user_turn = (
                isinstance(raw_data, dict)
                and raw_data.get("trace_boundary") == "user_input"
            )
            parent = None
            reference = raw_data.get("trace_parent") if isinstance(raw_data, dict) else None
            if not starts_user_turn and isinstance(reference, dict):
                # Mailbox dispatch is asynchronous: elapsed time cannot establish causality.
                parent_source = reference.get("trace_id")
                parent_span = reference.get("span_id")
                parent_context = None
                if type(parent_source) is int and 0 < parent_source <= 2**53 - 1:
                    parent_context = self._connection.execute(
                        "SELECT root_trace_id, assigned_agent_id FROM trace_contexts WHERE source_trace_id=?",
                        (parent_source,),
                    ).fetchone()
                if parent_context is not None:
                    parent = {
                        "trace_id": parent_context["root_trace_id"],
                        "agent_id": parent_context["assigned_agent_id"],
                        "span_id": parent_span if type(parent_span) is int and 0 < parent_span <= 2**53 - 1 else None,
                    }
            elif not starts_user_turn:
                candidates = [
                    candidate
                    for candidate in (
                        self._latest_unfinished_host_parent(timestamp),
                        self._latest_tool_call_parent(timestamp),
                    )
                    if candidate is not None
                ]
                parent = max(
                    candidates,
                    key=lambda candidate: _parse_time(str(candidate["candidate_at"])),
                    default=None,
                )
            if parent is None:
                root_trace_id = source_trace_id
                parent_span_id = None
                parent_agent_id = None
                assigned_agent_id = 1
                activation_order = 1
            else:
                root_trace_id = int(parent["trace_id"])
                parent_span_id = int(parent["span_id"]) if parent["span_id"] is not None else None
                parent_agent_id = int(parent["agent_id"])
                next_agent = self._connection.execute(
                    "SELECT COALESCE(MAX(agent_id), 0) + 1 FROM agents WHERE trace_id=?",
                    (root_trace_id,),
                ).fetchone()[0]
                assigned_agent_id = int(next_agent)
                activation_order = assigned_agent_id
            self._connection.execute(
                """
                INSERT INTO trace_contexts(
                    source_trace_id, root_trace_id, parent_span_id, parent_agent_id,
                    assigned_agent_id, activation_order, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    source_trace_id,
                    root_trace_id,
                    parent_span_id,
                    parent_agent_id,
                    assigned_agent_id,
                    activation_order,
                    timestamp,
                ),
            )
            context = {
                "root_trace_id": root_trace_id,
                "parent_span_id": parent_span_id,
                "parent_agent_id": parent_agent_id,
                "assigned_agent_id": assigned_agent_id,
                "activation_order": activation_order,
            }

        event = dict(raw_event)
        data = event.get("data")
        data = dict(data) if isinstance(data, dict) else {"client_data": data}
        data["source_trace_id"] = source_trace_id
        event["data"] = data
        event["trace_id"] = int(context["root_trace_id"])
        event["agent_id"] = int(context["assigned_agent_id"])
        event["activation_order"] = int(context["activation_order"])
        event["parent_agent_id"] = context["parent_agent_id"]
        if event.get("sender") == "host":
            event["parent_span_id"] = context["parent_span_id"]
        return event

    def _latest_unfinished_host_parent(self, timestamp: str) -> dict[str, Any] | None:
        """Return the newest genuinely active host candidate before ``timestamp``."""

        row = self._connection.execute(
            """
            SELECT start.trace_id, start.span_id, start.agent_id,
                   start.timestamp AS candidate_at
            FROM events AS start
            LEFT JOIN events AS finish
              ON finish.trace_id=start.trace_id
             AND finish.span_id=start.span_id
             AND finish.event_type='end'
            WHERE start.sender IN ('host', 'tool')
              AND start.event_type='start'
              AND start.timestamp <= ?
              AND finish.span_id IS NULL
            ORDER BY start.timestamp DESC, start.rowid DESC
            LIMIT 1
            """,
            (timestamp,),
        ).fetchone()
        return dict(row) if row is not None else None

    def _latest_tool_call_parent(self, timestamp: str) -> dict[str, Any] | None:
        """Find the host span whose model response most recently started a tool."""

        rows = self._connection.execute(
            """
            SELECT event.trace_id, event.agent_id, event.payload_json
            FROM events AS event
            JOIN traces AS trace ON trace.trace_id=event.trace_id
            WHERE event.sender='llm'
              AND event.event_type='end'
              AND event.timestamp <= ?
              AND trace.status='running'
            ORDER BY event.timestamp DESC, event.rowid DESC
            LIMIT 50
            """,
            (timestamp,),
        ).fetchall()
        for row in rows:
            payload = self._read_payload(row["payload_json"], ("tools_called", "parent_span_id", "timestamp"))
            parent_span_id = payload.get("parent_span_id")
            if payload.get("tools_called") and parent_span_id is not None:
                return {
                    "trace_id": int(row["trace_id"]),
                    "span_id": int(parent_span_id),
                    "agent_id": int(row["agent_id"]),
                    "candidate_at": str(payload["timestamp"]),
                }
        return None

    def list_traces(
        self,
        limit: int = 100,
        *,
        favorite: bool = False,
    ) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute(
                """
                SELECT trace_id, display_name, favorite
                FROM traces
                WHERE favorite=?
                ORDER BY updated_at DESC
                LIMIT ?
                """,
                (int(favorite), max(1, min(1_000, int(limit)))),
            ).fetchall()
        return [
            {**dict(row), "favorite": bool(row["favorite"])}
            for row in rows
        ]

    def update_trace_metadata(
        self,
        trace_id: int,
        *,
        display_name: str | None = None,
        favorite: bool | None = None,
    ) -> dict[str, Any] | None:
        assignments: list[str] = []
        values: list[Any] = []
        if display_name is not None:
            assignments.append("display_name=?")
            values.append(display_name)
        if favorite is not None:
            assignments.append("favorite=?")
            values.append(int(favorite))
        if not assignments:
            return None
        with self._lock, self._connection:
            cursor = self._connection.execute(
                f"UPDATE traces SET {', '.join(assignments)} WHERE trace_id=?",
                (*values, trace_id),
            )
            if not cursor.rowcount:
                return None
            row = self._connection.execute(
                "SELECT trace_id, display_name, favorite FROM traces WHERE trace_id=?",
                (trace_id,),
            ).fetchone()
        if row is None:
            return None
        return {**dict(row), "favorite": bool(row["favorite"])}

    def get_trace(self, trace_id: int) -> dict[str, Any] | None:
        with self._lock:
            trace = self._connection.execute(
                """SELECT trace_id, started_at, updated_at, status, display_name, favorite
                   FROM traces WHERE trace_id=?""",
                (trace_id,),
            ).fetchone()
            if trace is None:
                return None
            agents = self._connection.execute(
                """
                SELECT agent_id, parent_agent_id, agent_name, activation_order, first_seen_at
                FROM agents WHERE trace_id=? ORDER BY activation_order, agent_id
                """,
                (trace_id,),
            ).fetchall()
            rows = self._connection.execute(
                "SELECT payload_json FROM events WHERE trace_id=? ORDER BY timestamp, event_type DESC",
                (trace_id,),
            ).fetchall()
            events = [self._read_payload(row["payload_json"]) for row in rows]
        return {
            **dict(trace),
            "favorite": bool(trace["favorite"]),
            "agents": [dict(row) for row in agents],
            "events": events,
            "spans": assemble_spans(events),
        }

    def get_trace_timeline(self, trace_id: int) -> dict[str, Any] | None:
        """Return only fields required to draw a trace timeline."""

        with self._lock:
            trace = self._connection.execute(
                """SELECT trace_id, started_at, updated_at, status, display_name, favorite
                   FROM traces WHERE trace_id=?""",
                (trace_id,),
            ).fetchone()
            if trace is None:
                return None
            # Older tool events get their tiny display metadata once, without loading other context.
            legacy = self._connection.execute(
                "SELECT rowid, payload_json FROM events WHERE trace_id=? AND sender='tool' AND tool_display_json IS NULL",
                (trace_id,),
            ).fetchall()
            if legacy:
                with self._connection:
                    for row in legacy:
                        payload = self._read_payload(row["payload_json"], ("sender", "tools_called", "tool_call_results", "data"))
                        self._connection.execute("UPDATE events SET tool_display_json=? WHERE rowid=?",
                                                 (json.dumps(tool_display(payload)), row["rowid"]))
            agent_rows = self._connection.execute(
                """
                SELECT agent_id, parent_agent_id, agent_name, activation_order, first_seen_at
                FROM agents WHERE trace_id=? ORDER BY activation_order, agent_id
                """,
                (trace_id,),
            ).fetchall()
            event_rows = self._connection.execute(
                """
                SELECT trace_id, span_id, event_type, timestamp, sender, agent_id,
                       parent_span_id, tool_display_json
                FROM events
                WHERE trace_id=?
                ORDER BY timestamp, event_type DESC
                """,
                (trace_id,),
            ).fetchall()

        agents = [dict(row) for row in agent_rows]
        agents_by_id = {int(agent["agent_id"]): agent for agent in agents}
        events: list[dict[str, Any]] = []
        for row in event_rows:
            agent = agents_by_id[int(row["agent_id"])]
            events.append(
                {
                    "schema_version": 1,
                    "trace_id": int(row["trace_id"]),
                    "span_id": int(row["span_id"]),
                    "parent_span_id": row["parent_span_id"],
                    "agent_id": int(row["agent_id"]),
                    "parent_agent_id": agent["parent_agent_id"],
                    "agent_name": agent["agent_name"],
                    "activation_order": int(agent["activation_order"]),
                    "sender": row["sender"],
                    "type": row["event_type"],
                    "timestamp": row["timestamp"],
                    **json.loads(row["tool_display_json"] or "{}"),
                }
            )
        spans = assemble_spans(events)
        timeline_span_fields = (
            "schema_version", "trace_id", "span_id", "parent_span_id",
            "agent_id", "parent_agent_id", "agent_name", "activation_order",
            "sender", "type", "started_at", "ended_at", "duration_ms", "running",
            "tool_name", "tool_error",
        )
        return {
            **dict(trace),
            "favorite": bool(trace["favorite"]),
            "agent_count": len(agents),
            "span_count": len(spans),
            "agents": agents,
            "spans": [
                {field: span.get(field) for field in timeline_span_fields}
                for span in spans
            ],
        }

    def get_agent_token_statistics(
        self,
        trace_id: int,
        agent_id: int,
        start_ms: float | None = None,
        end_ms: float | None = None,
    ) -> dict[str, Any] | None:
        """Load token-only data for one agent and its direct child call trees."""

        with self._lock:
            selected = self._connection.execute(
                "SELECT agent_id FROM agents WHERE trace_id=? AND agent_id=?",
                (trace_id, agent_id),
            ).fetchone()
            if selected is None:
                return None
            agent_rows = self._connection.execute(
                """
                SELECT agent_id, parent_agent_id, agent_name, activation_order
                FROM agents WHERE trace_id=? ORDER BY activation_order, agent_id
                """,
                (trace_id,),
            ).fetchall()

        agents = [dict(row) for row in agent_rows]
        children_by_parent: dict[int, list[int]] = {}
        for agent in agents:
            parent = agent["parent_agent_id"]
            if parent is not None:
                children_by_parent.setdefault(int(parent), []).append(int(agent["agent_id"]))
        relevant_agent_ids = sorted(_descendant_agent_ids(agent_id, children_by_parent))
        placeholders = ",".join("?" for _ in relevant_agent_ids)

        with self._lock:
            llm_rows = self._connection.execute(
                f"""
                SELECT span_id, agent_id,
                       MIN(timestamp) AS started_at,
                       MAX(CASE WHEN event_type='end' THEN timestamp END) AS ended_at,
                       MAX(CASE WHEN event_type='start' THEN token_usage_json END) AS start_usage,
                       MAX(CASE WHEN event_type='end' THEN token_usage_json END) AS end_usage
                FROM events
                WHERE trace_id=? AND sender='llm' AND agent_id IN ({placeholders})
                GROUP BY span_id, agent_id
                ORDER BY started_at, span_id
                """,
                (trace_id, *relevant_agent_ids),
            ).fetchall()
            host_rows = self._connection.execute(
                f"""
                SELECT agent_id, span_id, timestamp
                FROM events
                WHERE trace_id=? AND sender='host' AND event_type='start'
                  AND agent_id IN ({placeholders})
                ORDER BY timestamp, span_id
                """,
                (trace_id, *relevant_agent_ids),
            ).fetchall()
            tool_rows = self._connection.execute(
                """
                SELECT span_id, MIN(timestamp) AS started_at,
                       MAX(CASE WHEN event_type='end' THEN timestamp END) AS ended_at,
                       MAX(CASE WHEN event_type='start' THEN tool_display_json END) AS display
                FROM events WHERE trace_id=? AND agent_id=? AND sender='tool'
                GROUP BY span_id ORDER BY ended_at, span_id
                """,
                (trace_id, agent_id),
            ).fetchall()

        calls: list[dict[str, Any]] = []
        for row in llm_rows:
            end_usage = json.loads(row["end_usage"] or "{}")
            start_usage = json.loads(row["start_usage"] or "{}")
            calls.append(
                {
                    "spanId": int(row["span_id"]),
                    "agentId": int(row["agent_id"]),
                    "startedAt": str(row["started_at"]),
                    "endedAt": row["ended_at"],
                    **_token_cost_breakdown(end_usage or start_usage),
                }
            )

        own_calls = [call for call in calls if call["agentId"] == agent_id]
        # Attribute each completed tool invocation to exactly the next own LLM call.
        # Multiple calls in one tool round share that model cost equally.
        pending_tools = [row for row in tool_rows if row["ended_at"] is not None]
        tool_costs: dict[str, dict[str, Any]] = {}
        cursor = 0
        for call in own_calls:
            preceding = []
            while cursor < len(pending_tools):
                row = pending_tools[cursor]
                if (row["ended_at"], row["span_id"]) > (call["startedAt"], call["spanId"]):
                    break
                preceding.append(row)
                cursor += 1
            if not preceding:
                continue
            if not _in_time_range(call["startedAt"], call["endedAt"], start_ms, end_ms):
                continue
            share = call["weightedCost"] / len(preceding)
            for row in preceding:
                name = json.loads(row["display"] or "{}").get("tool_name") or "Unknown tool"
                bucket = tool_costs.setdefault(name, {"name": name, "weightedCost": 0, "toolCalls": 0})
                bucket["weightedCost"] += share
                bucket["toolCalls"] += 1
        calls = [call for call in calls if _in_time_range(call["startedAt"], call["endedAt"], start_ms, end_ms)]
        own_calls = [call for call in calls if call["agentId"] == agent_id]
        llm_points = [
            {
                **call,
                "index": index,
                "label": f"LLM call {index}",
                "llmCalls": 1,
            }
            for index, call in enumerate(own_calls, 1)
        ]
        first_host_by_agent: dict[int, int] = {}
        for row in host_rows:
            first_host_by_agent.setdefault(int(row["agent_id"]), int(row["span_id"]))

        direct_children = sorted(
            (agent for agent in agents if agent["parent_agent_id"] == agent_id),
            key=lambda agent: (int(agent["activation_order"]), int(agent["agent_id"])),
        )
        subagent_points: list[dict[str, Any]] = []
        for index, child in enumerate(direct_children, 1):
            child_id = int(child["agent_id"])
            target_span = first_host_by_agent.get(child_id)
            if target_span is None:
                continue
            descendants = _descendant_agent_ids(child_id, children_by_parent)
            branch_calls = [call for call in calls if call["agentId"] in descendants]
            if start_ms is not None and not branch_calls:
                continue
            total = _sum_token_costs(branch_calls)
            subagent_points.append(
                {
                    **total,
                    "index": index,
                    "spanId": target_span,
                    "agentId": child_id,
                    "label": str(child["agent_name"]),
                    "llmCalls": len(branch_calls),
                }
            )

        return {
            "agentId": agent_id,
            "llmCalls": llm_points,
            "subagentCalls": subagent_points,
            "toolCosts": sorted(tool_costs.values(), key=lambda item: (-item["weightedCost"], item["name"])),
            "totalCost": sum(point["weightedCost"] for point in llm_points)
            + sum(point["weightedCost"] for point in subagent_points),
        }

    def get_range_statistics(self, trace_id: int, start_ms: float, end_ms: float) -> dict[str, Any] | None:
        """Aggregate compact columns only; never resolve message/context snapshots."""
        with self._lock:
            if self._connection.execute("SELECT 1 FROM traces WHERE trace_id=?", (trace_id,)).fetchone() is None:
                return None
            rows = self._connection.execute(
                """SELECT span_id, agent_id, sender, MIN(timestamp) AS started_at,
                          MAX(CASE WHEN event_type='end' THEN timestamp END) AS ended_at,
                          MAX(CASE WHEN event_type='end' THEN token_usage_json END) AS usage,
                          MAX(tool_display_json) AS display
                   FROM events WHERE trace_id=? GROUP BY span_id
                   ORDER BY started_at, span_id""", (trace_id,),
            ).fetchall()
        selected = [row for row in rows if _in_time_range(row["started_at"], row["ended_at"], start_ms, end_ms)]
        llm = [row for row in selected if row["sender"] == "llm"]
        tools = [row for row in selected if row["sender"] == "tool"]
        return {
            "durationMs": end_ms - start_ms,
            "spanCount": len(selected),
            "llmCalls": len(llm),
            **_sum_token_costs([_token_cost_breakdown(json.loads(row["usage"] or "{}")) for row in llm]),
            "tools": [{"spanId": row["span_id"], "agentId": row["agent_id"],
                       "startedAt": row["started_at"],
                       "name": json.loads(row["display"] or "{}").get("tool_name") or "Tool"} for row in tools],
        }

    def get_span(self, trace_id: int, span_id: int) -> dict[str, Any] | None:
        with self._lock:
            rows = self._connection.execute(
                """
                SELECT payload_json FROM events
                WHERE trace_id=? AND span_id=?
                ORDER BY timestamp, event_type DESC
                """,
                (trace_id, span_id),
            ).fetchall()
            spans = assemble_spans([self._read_payload(row["payload_json"]) for row in rows])
        return spans[0] if spans else None

    def get_span_details(self, trace_id: int, span_id: int) -> dict[str, Any] | None:
        """Return non-input span fields loaded by the expandable detail sections."""

        span = self.get_span(trace_id, span_id)
        if span is None:
            return None
        return {
            key: value
            for key, value in span.items()
            if key not in {"user_inputs", "start_event", "end_event"}
        }

    def get_span_user_inputs(
        self,
        trace_id: int,
        span_id: int,
        *,
        offset: int = 0,
        limit: int = 10,
    ) -> dict[str, Any] | None:
        """Page user inputs newest-first so older items can be appended on scroll."""

        span = self.get_span(trace_id, span_id)
        if span is None:
            return None
        raw_inputs = span.get("user_inputs")
        inputs = raw_inputs if isinstance(raw_inputs, list) else []
        newest_first = list(reversed(inputs))
        start = max(0, int(offset))
        size = max(1, min(100, int(limit)))
        items = newest_first[start:start + size]
        return {
            "items": items,
            "offset": start,
            "limit": size,
            "total": len(inputs),
            "has_more": start + len(items) < len(inputs),
        }

    def prune_expired(self, *, now: datetime | None = None, limit: int = 100) -> list[int]:
        cutoff = ((now or datetime.now(timezone.utc)) - timedelta(days=3)).isoformat()
        with self._lock, self._connection:
            rows = self._connection.execute(
                "SELECT trace_id FROM traces WHERE favorite=0 AND julianday(started_at) <= julianday(?) ORDER BY started_at LIMIT ?",
                (cutoff, limit),
            ).fetchall()
            ids = [int(row[0]) for row in rows]
            for trace_id in ids:
                self._connection.execute("DELETE FROM traces WHERE trace_id=?", (trace_id,))
                self._connection.execute("DELETE FROM trace_contexts WHERE root_trace_id=? OR source_trace_id=?", (trace_id, trace_id))
            if ids:
                self._connection.execute("DELETE FROM snapshots WHERE snapshot_id NOT IN (SELECT snapshot_id FROM trace_snapshots)")
            return ids

    def delete_trace(self, trace_id: int) -> bool:
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "DELETE FROM traces WHERE trace_id=?",
                (trace_id,),
            )
            self._connection.execute(
                "DELETE FROM trace_contexts WHERE root_trace_id=? OR source_trace_id=?",
                (trace_id, trace_id),
            )
            self._connection.execute(
                "DELETE FROM snapshots WHERE snapshot_id NOT IN (SELECT snapshot_id FROM trace_snapshots)"
            )
        return bool(cursor.rowcount)


def assemble_spans(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    grouped: dict[int, dict[str, dict[str, Any]]] = {}
    for event in events:
        grouped.setdefault(int(event["span_id"]), {})[str(event["type"])] = event

    spans: list[dict[str, Any]] = []
    for span_id, pair in grouped.items():
        start = pair.get("start")
        end = pair.get("end")
        base = start or end
        if base is None:
            continue
        merged = dict(start or {})
        for key, value in (end or {}).items():
            if value not in (None, "", [], {}):
                merged[key] = value
        started_at = (start or end or {}).get("timestamp")
        ended_at = end.get("timestamp") if end else None
        duration_ms = None
        if started_at and ended_at:
            try:
                duration_ms = max(0.0, (_parse_time(ended_at) - _parse_time(started_at)).total_seconds() * 1000)
            except ValueError:
                duration_ms = None
        spans.append(
            {
                **merged,
                "span_id": span_id,
                "type": "span",
                "started_at": started_at,
                "ended_at": ended_at,
                "duration_ms": duration_ms,
                "running": end is None,
                "start_event": start,
                "end_event": end,
            }
        )
    spans.sort(key=lambda span: (str(span.get("started_at") or ""), int(span["span_id"])))
    previous_by_lane: dict[tuple[int, str], dict[str, Any]] = {}
    for span in spans:
        lane = (int(span.get("agent_id") or 0), str(span.get("sender") or ""))
        previous = previous_by_lane.get(lane)
        next_started_at = span.get("started_at")
        if span.get("sender") != "tool" and previous is not None and previous["running"] and next_started_at:
            previous_started_at = previous.get("started_at")
            previous["ended_at"] = next_started_at
            previous["running"] = False
            if previous_started_at:
                try:
                    previous["duration_ms"] = max(
                        0.0,
                        (_parse_time(next_started_at) - _parse_time(previous_started_at)).total_seconds() * 1000,
                    )
                except ValueError:
                    previous["duration_ms"] = None
        previous_by_lane[lane] = span
    return spans


def _parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _token_number(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _token_cost_breakdown(usage: dict[str, Any]) -> dict[str, int]:
    details = usage.get("details") if isinstance(usage.get("details"), dict) else {}
    input_details = details.get("input_token_details")
    if not isinstance(input_details, dict):
        input_details = usage.get("input_token_details")
    if not isinstance(input_details, dict):
        input_details = {}
    input_tokens = _token_number(usage.get("input_tokens", details.get("input_tokens")))
    output_tokens = _token_number(usage.get("output_tokens", details.get("output_tokens")))
    cached_tokens = min(input_tokens, _token_number(input_details.get("cached_tokens")))
    uncached_tokens = input_tokens - cached_tokens
    return {
        "inputTokens": input_tokens,
        "uncachedInputTokens": uncached_tokens,
        "outputTokens": output_tokens,
        "cachedTokens": cached_tokens,
        "weightedCost": output_tokens * 100 + cached_tokens + uncached_tokens * 50,
    }


def _descendant_agent_ids(root_agent_id: int, children_by_parent: dict[int, list[int]]) -> set[int]:
    result: set[int] = set()
    pending = [root_agent_id]
    while pending:
        current = pending.pop()
        if current in result:
            continue
        result.add(current)
        pending.extend(children_by_parent.get(current, []))
    return result


def _sum_token_costs(calls: list[dict[str, Any]]) -> dict[str, int]:
    fields = (
        "inputTokens",
        "uncachedInputTokens",
        "outputTokens",
        "cachedTokens",
        "weightedCost",
    )
    return {field: sum(int(call[field]) for call in calls) for field in fields}


__all__ = ["TraceStorage", "assemble_spans"]
