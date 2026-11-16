"""Persistence for middleware observations, separate from timeline spans."""

import json
from typing import Any

from .snapshots import REF, digest, dumps, encode_events, resolve_event


def state_diff(before: Any, after: Any, path: str = ""):
    if isinstance(before, dict) and isinstance(after, dict):
        for key in sorted(before.keys() | after.keys()):
            child = path + "/" + key.replace("~", "~0").replace("/", "~1")
            if key not in before:
                yield child, "new", None, after[key]
            elif key not in after:
                yield child, "del", before[key], None
            else:
                yield from state_diff(before[key], after[key], child)
    elif dumps(before) != dumps(after):
        yield path, "modify", before, after


def validate_observation(event: dict) -> dict:
    obs = event["data"]["middleware_state"]
    if (
        event["sender"] != "host" or event["type"] != "end"
        or not isinstance(obs, dict)
        or obs.get("stage") not in {"before_model", "after_model", "wrap_model_call", "wrap_tool_call"}
        or type(obs.get("host_span_id")) is not int
        or not 0 < obs["host_span_id"] < 2**53
        or type(obs.get("sequence")) is not int
        or not 0 < obs["sequence"] < 2**53
        or obs.get("branch_id") is not None and not isinstance(obs["branch_id"], str)
        or not all(isinstance(obs.get(key), str) for key in ("middleware_id", "middleware_name", "started_at", "ended_at"))
        or type(obs.get("duration_ms")) not in (int, float)
        or not isinstance(obs.get("activity_intervals"), list)
        or not all(isinstance(interval, dict) and isinstance(interval.get("started_at"), str)
                   and isinstance(interval.get("ended_at"), str) for interval in obs["activity_intervals"])
        or not isinstance(obs.get("pending_update", {}), dict)
        or ("final_state" in obs and not isinstance(obs["final_state"], dict))
        or not isinstance(obs.get("segments"), list)
        or not obs["segments"]
        or not all(isinstance(segment, dict) and isinstance(segment.get("before"), dict)
                   and isinstance(segment.get("after"), dict) for segment in obs["segments"])
    ):
        raise ValueError("Invalid middleware state observation")
    return event


class MiddlewareStateStore:
    def __init__(self, connection) -> None:
        self.db = connection
        connection.executescript("""
            CREATE TABLE IF NOT EXISTS middleware_state_windows (
                trace_id INTEGER REFERENCES traces(trace_id) ON DELETE CASCADE,
                host_span_id INTEGER, agent_id INTEGER, revision INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
                PRIMARY KEY(trace_id, host_span_id)
            );
            CREATE TABLE IF NOT EXISTS middleware_state_commits (
                observation_id INTEGER,
                trace_id INTEGER REFERENCES traces(trace_id) ON DELETE CASCADE,
                host_span_id INTEGER, sequence INTEGER, metadata TEXT, change_count INTEGER,
                PRIMARY KEY(trace_id, observation_id)
            );
            CREATE INDEX IF NOT EXISTS middleware_commit_window
                ON middleware_state_commits(trace_id, host_span_id, sequence, observation_id);
            CREATE TABLE IF NOT EXISTS middleware_state_changes (
                trace_id INTEGER, observation_id INTEGER,
                ordinal INTEGER, path TEXT, operation TEXT, before_ref TEXT, after_ref TEXT,
                PRIMARY KEY(trace_id, observation_id, ordinal),
                FOREIGN KEY(trace_id, observation_id) REFERENCES middleware_state_commits(trace_id, observation_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS middleware_state (
                trace_id INTEGER REFERENCES traces(trace_id) ON DELETE CASCADE,
                agent_id INTEGER, session_epoch INTEGER, branch_id TEXT,
                sequence INTEGER, observation_id INTEGER, snapshot_ref TEXT,
                PRIMARY KEY(trace_id, agent_id, session_epoch, branch_id)
            );
        """)
        # CREATE TABLE IF NOT EXISTS leaves databases from the first state
        # observation implementation unchanged. Migrate before accepting events.
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            window_columns = {row[1] for row in connection.execute("PRAGMA table_info(middleware_state_windows)")}
            if "status" not in window_columns:
                connection.execute(
                    "ALTER TABLE middleware_state_windows ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'"
                )
            change_columns = {row[1] for row in connection.execute("PRAGMA table_info(middleware_state_changes)")}
            if "trace_id" not in change_columns:
                connection.execute("ALTER TABLE middleware_state_changes ADD COLUMN trace_id INTEGER")
                connection.execute("""
                    UPDATE middleware_state_changes SET trace_id=(
                        SELECT trace_id FROM middleware_state_commits
                        WHERE middleware_state_commits.observation_id=middleware_state_changes.observation_id
                    )
                """)

    def save(self, trace: int, value: Any) -> str:
        encoded, objects = encode_events([{"data": value}])
        root = encoded[0]["data"]
        if isinstance(root, dict) and REF in root:
            ref = root[REF]
        else:
            ref = digest(root)
            objects[ref] = root
        self.db.executemany("INSERT OR IGNORE INTO snapshots VALUES (?, ?)",
                            [(key, dumps(node)) for key, node in objects.items()])
        self.db.executemany("INSERT OR IGNORE INTO trace_snapshots VALUES (?, ?)",
                            [(trace, key) for key in objects])
        return ref

    def commit_baseline(self, event: dict) -> None:
        trace, agent, identity = event["trace_id"], event["agent_id"], event["span_id"]
        ref = self.save(trace, event["data"]["state"])
        self.db.execute("""
            INSERT INTO middleware_state VALUES (?, ?, ?, '@committed', ?, ?, ?)
            ON CONFLICT(trace_id, agent_id, session_epoch, branch_id) DO UPDATE SET
                sequence=excluded.sequence, observation_id=excluded.observation_id, snapshot_ref=excluded.snapshot_ref
            WHERE excluded.sequence > middleware_state.sequence
        """, (trace, agent, event["data"]["source_trace_id"], identity, identity, ref))

    def put(self, event: dict) -> dict | None:
        obs = dict(event["data"]["middleware_state"])
        segments = obs.pop("segments")
        trace, agent, identity = event["trace_id"], event["agent_id"], event["span_id"]
        host, seq = obs["host_span_id"], obs["sequence"]
        if self.db.execute("SELECT 1 FROM middleware_state_commits WHERE trace_id=? AND observation_id=?",
                           (trace, identity)).fetchone():
            return None

        def save(value: Any) -> str:
            return self.save(trace, value)

        changes = []
        for segment in segments:
            for path, op, before, after in state_diff(segment["before"], segment["after"]):
                changes.append((trace, identity, len(changes), path, op,
                                None if op == "new" else save(before),
                                None if op == "del" else save(after)))
        obs["base_snapshot_ref"] = save(segments[0]["before"])
        obs["state_snapshot_ref"] = save(obs.pop("final_state", segments[-1]["after"]))
        obs["state_view"] = "observed"
        pending = obs.pop("pending_update", {})
        obs["pending_fields"] = list(pending)
        if pending:
            obs["pending_update_ref"] = save(pending)
        obs["summary"] = " ".join(f"{sign}{sum(row[4] == op for row in changes)}"
                                  for sign, op in (("+", "new"), ("-", "del"), ("~", "modify")))
        self.db.execute("INSERT INTO middleware_state_commits VALUES (?, ?, ?, ?, ?, ?)",
                        (identity, trace, host, seq, dumps(obs), len(changes)))
        self.db.executemany("""
            INSERT INTO middleware_state_changes(trace_id, observation_id, ordinal, path, operation, before_ref, after_ref)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, changes)
        self.db.execute("""
            INSERT INTO middleware_state VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(trace_id, agent_id, session_epoch, branch_id) DO UPDATE SET
                sequence=excluded.sequence, observation_id=excluded.observation_id, snapshot_ref=excluded.snapshot_ref
            WHERE excluded.sequence > middleware_state.sequence
        """, (trace, agent, event["data"]["source_trace_id"], obs.get("branch_id") or "",
              seq, identity, obs["state_snapshot_ref"]))
        return self.update_window(trace, host, agent)

    def update_window(self, trace: int, host: int, agent: int, status: str = "pending") -> dict:
        # Keep SQLite 3.24–3.34 compatibility: UPSERT works there, RETURNING does not.
        self.db.execute("""
            INSERT INTO middleware_state_windows(trace_id, host_span_id, agent_id, revision, status)
            VALUES (?, ?, ?, 1, ?)
            ON CONFLICT(trace_id, host_span_id) DO UPDATE SET revision=revision+1,
              status=CASE WHEN excluded.status='pending' THEN middleware_state_windows.status ELSE excluded.status END
        """, (trace, host, agent, status))
        row = self.db.execute(
            "SELECT revision FROM middleware_state_windows WHERE trace_id=? AND host_span_id=?", (trace, host)
        ).fetchone()
        return {"kind": "state_commits_updated", "trace_id": trace, "host_span_id": host, "revision": row[0]}

    def commits(self, trace: int, host: int, cursor: int, limit: int) -> dict:
        rows = self.db.execute("""
            SELECT observation_id, sequence, metadata, change_count FROM middleware_state_commits
            WHERE trace_id=? AND host_span_id=? AND sequence>?
            ORDER BY sequence LIMIT ?
        """, (trace, host, cursor, limit + 1)).fetchall()
        revision = self.db.execute("SELECT revision, status FROM middleware_state_windows WHERE trace_id=? AND host_span_id=?",
                                   (trace, host)).fetchone()
        return {"items": [{**json.loads(row[2]), "observation_id": row[0], "sequence": row[1],
                           "change_count": row[3]} for row in rows[:limit]],
                "revision": revision[0] if revision else 0,
                "status": revision[1] if revision else None,
                "next_cursor": rows[limit - 1][1] if len(rows) > limit else None}

    def observation(self, trace: int, host: int, identity: int, lookup) -> dict | None:
        row = self.db.execute("""
            SELECT metadata FROM middleware_state_commits WHERE trace_id=? AND host_span_id=? AND observation_id=?
        """, (trace, host, identity)).fetchone()
        if row is None or not (ref := json.loads(row[0]).get("state_snapshot_ref")):
            return None
        changes = {}
        for path, operation, before in self.db.execute("""
            SELECT path, operation, before_ref FROM middleware_state_changes
            WHERE trace_id=? AND observation_id=? ORDER BY ordinal
        """, (trace, identity)):
            # The earliest value is the baseline when a hook writes a path twice.
            changes.setdefault(path, {"existed": operation != "new",
                                      "before": {REF: before} if before else None})
        return resolve_event({"data": {"state": {REF: ref}, "changes": changes}}, lookup)["data"]

    def changes(self, trace: int, identity: int, cursor: int, limit: int, lookup) -> dict | None:
        if not self.db.execute("SELECT 1 FROM middleware_state_commits WHERE trace_id=? AND observation_id=?",
                               (trace, identity)).fetchone():
            return None
        rows = self.db.execute("""
            SELECT ordinal, path, operation, before_ref, after_ref FROM middleware_state_changes
            WHERE trace_id=? AND observation_id=? AND ordinal>? ORDER BY ordinal LIMIT ?
        """, (trace, identity, cursor, limit + 1)).fetchall()
        def preview(ref: str | None) -> str | None:
            if ref is None:
                return None
            node = lookup(ref)
            # Avoid expanding a large referenced subtree in a summary request.
            if isinstance(node, (dict, list)):
                return dumps(node)[:512] if REF not in dumps(node) else ("{…}" if isinstance(node, dict) else "[…]")
            return dumps(node)[:512]

        return {"items": [{"ordinal": r[0], "path": r[1], "operation": r[2],
                           "before": preview(r[3]), "after": preview(r[4])} for r in rows[:limit]],
                "next_cursor": rows[limit - 1][0] if len(rows) > limit else None}

    def value(self, trace: int, identity: int, ordinal: int, side: str, lookup) -> Any:
        row = self.db.execute("""
            SELECT before_ref, after_ref FROM middleware_state_changes
            WHERE trace_id=? AND observation_id=? AND ordinal=?
        """, (trace, identity, ordinal)).fetchone()
        if row is None or (ref := row[0 if side == "before" else 1]) is None:
            raise KeyError(ordinal)
        return resolve_event({"data": {REF: ref}}, lookup)["data"]
