from __future__ import annotations

from nTrace.storage import TraceStorage, assemble_spans


def test_tool_costs_share_next_thought_once_and_ignore_unfinished_tools(tmp_path):
    storage = TraceStorage(tmp_path / "tools.sqlite3")
    def point(kind, span, sender, second, **fields):
        return event(kind, span_id=span, sender=sender,
                     timestamp=f"2026-01-01T00:00:{second:02d}.000Z", **fields)
    try:
        storage.put_events([
            point("start", 1, "host", 0),
            point("start", 2, "llm", 1),
            point("end", 2, "llm", 2, token_usage={"output_tokens": 99}),
            point("start", 3, "tool", 3, tools_called=[{"name": "read"}]),
            point("start", 4, "tool", 3, tools_called=[{"name": "search"}]),
            point("start", 5, "tool", 3, tools_called=[{"name": "unfinished"}]),
            point("end", 3, "tool", 4), point("end", 4, "tool", 4),
            point("start", 6, "llm", 5),
            point("end", 6, "llm", 6, token_usage={"output_tokens": 10}),
            point("start", 7, "llm", 7),
            point("end", 7, "llm", 8, token_usage={"output_tokens": 20}),
        ])
        stats = storage.get_agent_token_statistics(101, 1)
        assert stats["toolCosts"] == [
            {"name": "read", "weightedCost": 500, "toolCalls": 1},
            {"name": "search", "weightedCost": 500, "toolCalls": 1},
        ]
    finally:
        storage.close()


def event(event_type="start", **overrides):
    payload = {
        "schema_version": 1,
        "trace_id": 101,
        "span_id": 201,
        "parent_span_id": None,
        "agent_id": 1,
        "parent_agent_id": None,
        "agent_name": "main",
        "activation_order": 1,
        "sender": "host",
        "type": event_type,
        "timestamp": "2026-01-01T00:00:00.000Z" if event_type == "start" else "2026-01-01T00:00:02.500Z",
        "system_prompt": "system",
        "user_inputs": ["hello"],
        "output": None,
        "tools": [],
        "tools_called": [],
        "tool_call_results": [],
        "token_usage": {},
        "data": {},
    }
    payload.update(overrides)
    return payload


def test_range_statistics_intersections_and_descendants_without_payload(tmp_path):
    from datetime import datetime
    storage = TraceStorage(tmp_path / "range.sqlite3")
    def point(kind, span, sender, second, **fields):
        return event(kind, span_id=span, sender=sender,
                     timestamp=f"2026-01-01T00:00:{second:02d}.000Z", **fields)
    storage.put_events([
        point("start", 1, "host", 0),
        point("start", 2, "llm", 1), point("end", 2, "llm", 2, token_usage={"output_tokens": 90}),
        point("start", 3, "tool", 3, tools_called=[{"name": "read"}]), point("end", 3, "tool", 4),
        point("start", 4, "llm", 5), point("end", 4, "llm", 7, token_usage={"output_tokens": 2}),
        point("start", 5, "host", 5, trace_id=102, agent_name="collector"),
        point("start", 6, "llm", 6, trace_id=102, agent_name="collector", parent_span_id=5),
        point("end", 6, "llm", 8, trace_id=102, agent_name="collector", parent_span_id=5, token_usage={"output_tokens": 3}),
    ])
    base = datetime.fromisoformat("2026-01-01T00:00:00+00:00").timestamp() * 1000
    def forbid_payload(*args, **kwargs):
        raise AssertionError("Statistics must not resolve snapshots")
    storage._read_payload = forbid_payload
    try:
        result = storage.get_range_statistics(101, base + 3500, base + 6500)
        assert result["durationMs"] == 3000
        assert result["llmCalls"] == 2
        assert result["weightedCost"] == 500
        assert [tool["name"] for tool in result["tools"]] == ["read"]
        stats = storage.get_agent_token_statistics(101, 1, base + 5500, base + 6500)
        assert [call["spanId"] for call in stats["llmCalls"]] == [4]
        assert stats["subagentCalls"][0]["weightedCost"] == 300
        assert stats["totalCost"] == 500
        assert stats["toolCosts"][0]["weightedCost"] == 200
        assert storage.get_range_statistics(999, base, base + 1000) is None
    finally:
        storage.close()


def test_storage_is_idempotent_persistent_and_assembles_out_of_order(tmp_path) -> None:
    path = tmp_path / "trace.sqlite3"
    storage = TraceStorage(path)
    storage.put_events([event("end", output="done"), event("start")])
    storage.put_events([event("start")])
    detail = storage.get_trace(101)
    assert detail is not None
    assert len(detail["events"]) == 2
    assert detail["spans"][0]["duration_ms"] == 2500
    assert detail["spans"][0]["output"] == "done"
    assert detail["status"] == "running"
    assert detail["started_at"] == "2026-01-01T00:00:00.000Z"
    assert detail["updated_at"] == "2026-01-01T00:00:02.500Z"
    storage.close()

    reopened = TraceStorage(path)
    assert reopened.get_trace(101)["spans"][0]["duration_ms"] == 2500
    reopened.close()


def test_start_only_span_remains_running(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    storage.put_events([event("start")])
    span = storage.get_trace(101)["spans"][0]
    assert span["running"] is True
    assert span["ended_at"] is None
    storage.close()


def test_timeline_omits_heavy_payload_and_span_detail_loads_it_on_demand(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    storage.put_events(
        [
            event("start", system_prompt="large-system", user_inputs=["large-input"]),
            event(
                "end",
                system_prompt=None,
                output="large-output",
                token_usage={"total_tokens": 123},
                tool_call_results=[{"content": "large-result"}],
            ),
        ]
    )

    timeline = storage.get_trace_timeline(101)
    assert timeline is not None
    assert "events" not in timeline
    assert "system_prompt" not in timeline["spans"][0]
    assert "user_inputs" not in timeline["spans"][0]
    assert "output" not in timeline["spans"][0]
    assert "token_usage" not in timeline["spans"][0]

    span = storage.get_span(101, 201)
    assert span is not None
    assert span["system_prompt"] == "large-system"
    assert span["output"] == "large-output"
    assert span["tool_call_results"] == [{"content": "large-result"}]

    details = storage.get_span_details(101, 201)
    assert details is not None
    assert details["system_prompt"] == "large-system"
    assert "user_inputs" not in details
    assert "start_event" not in details
    assert "end_event" not in details
    storage.close()


def test_trace_list_is_name_only_and_agent_token_stats_load_separately(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    storage.put_events(
        [
            event("start", trace_id=101, span_id=200, timestamp="2026-01-01T00:00:00.000Z"),
            event(
                "start", trace_id=101, span_id=201, sender="llm", parent_span_id=200,
                timestamp="2026-01-01T00:00:00.100Z",
            ),
            event(
                "end", trace_id=101, span_id=201, sender="llm", parent_span_id=200,
                timestamp="2026-01-01T00:00:00.200Z",
                token_usage={"input_tokens": 10, "output_tokens": 1},
            ),
            event(
                "start", trace_id=102, span_id=300, agent_name="collector",
                timestamp="2026-01-01T00:00:01.000Z",
            ),
            event(
                "start", trace_id=102, span_id=301, sender="llm", parent_span_id=300,
                agent_name="collector", timestamp="2026-01-01T00:00:01.100Z",
            ),
            event(
                "end", trace_id=102, span_id=301, sender="llm", parent_span_id=300,
                agent_name="collector", timestamp="2026-01-01T00:00:01.200Z",
                token_usage={
                    "input_tokens": 20,
                    "output_tokens": 2,
                    "input_token_details": {"cached_tokens": 5},
                },
            ),
            event(
                "start", trace_id=103, span_id=400, agent_name="coder",
                timestamp="2026-01-01T00:00:02.000Z",
            ),
            event(
                "start", trace_id=103, span_id=401, sender="llm", parent_span_id=400,
                agent_name="coder", timestamp="2026-01-01T00:00:02.100Z",
            ),
            event(
                "end", trace_id=103, span_id=401, sender="llm", parent_span_id=400,
                agent_name="coder", timestamp="2026-01-01T00:00:02.200Z",
                token_usage={"input_tokens": 4, "output_tokens": 1},
            ),
        ]
    )

    assert storage.list_traces() == [
        {"trace_id": 101, "display_name": None, "favorite": False}
    ]
    stats = storage.get_agent_token_statistics(101, 1)
    assert stats is not None
    assert [(point["spanId"], point["weightedCost"]) for point in stats["llmCalls"]] == [(201, 600)]
    assert [
        (point["spanId"], point["weightedCost"], point["llmCalls"])
        for point in stats["subagentCalls"]
    ] == [(300, 1255, 2)]
    assert stats["totalCost"] == 1855
    storage.close()


def test_trace_metadata_is_persisted_and_partitions_favorites(tmp_path) -> None:
    database = tmp_path / "trace.sqlite3"
    storage = TraceStorage(database)
    storage.put_events([event("start")])

    updated = storage.update_trace_metadata(
        101,
        display_name="Checkout investigation",
        favorite=True,
    )

    assert updated == {
        "trace_id": 101,
        "display_name": "Checkout investigation",
        "favorite": True,
    }
    assert storage.list_traces() == []
    assert storage.list_traces(favorite=True) == [updated]
    storage.close()

    reopened = TraceStorage(database)
    assert reopened.list_traces(favorite=True) == [updated]
    reopened.close()


def test_span_user_inputs_are_paged_newest_first(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    storage.put_events([event("start", user_inputs=[f"input-{index}" for index in range(25)])])

    first = storage.get_span_user_inputs(101, 201)
    assert first == {
        "items": [f"input-{index}" for index in range(24, 14, -1)],
        "offset": 0,
        "limit": 10,
        "total": 25,
        "has_more": True,
    }
    last = storage.get_span_user_inputs(101, 201, offset=20, limit=10)
    assert last == {
        "items": [f"input-{index}" for index in range(4, -1, -1)],
        "offset": 20,
        "limit": 10,
        "total": 25,
        "has_more": False,
    }
    storage.close()


def test_delete_trace_removes_events_agents_and_context(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    storage.put_events([event("start")])

    assert storage.delete_trace(101) is True
    assert storage.get_trace(101) is None
    assert storage.get_trace_timeline(101) is None
    assert storage.get_span(101, 201) is None
    assert storage.delete_trace(101) is False
    storage.close()


def test_server_infers_child_trace_from_active_host_timing(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    root_start = event("start", trace_id=101, span_id=201, agent_name="conductor")
    child_start = event(
        "start",
        trace_id=102,
        span_id=301,
        agent_name="collector",
        timestamp="2026-01-01T00:00:01.000Z",
    )
    child_end = event(
        "end",
        trace_id=102,
        span_id=301,
        agent_name="collector",
        timestamp="2026-01-01T00:00:02.000Z",
    )
    root_end = event(
        "end",
        trace_id=101,
        span_id=201,
        agent_name="conductor",
        timestamp="2026-01-01T00:00:03.000Z",
    )

    stored = storage.put_events([root_start, child_start, child_end, root_end])
    detail = storage.get_trace(101)

    assert [item["trace_id"] for item in stored] == [101, 101, 101, 101]
    assert detail is not None
    assert [agent["agent_id"] for agent in detail["agents"]] == [1, 2]
    child_span = next(span for span in detail["spans"] if span["span_id"] == 301)
    assert child_span["agent_id"] == 2
    assert child_span["parent_agent_id"] == 1
    assert child_span["parent_span_id"] == 201
    assert child_span["data"]["source_trace_id"] == 102
    assert storage.get_trace(102) is None
    assert detail["status"] == "running"
    storage.close()


def test_user_input_boundary_starts_a_new_root_while_previous_host_is_active(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    stored = storage.put_events(
        [
            event("start", trace_id=101, span_id=201, agent_name="conductor"),
            event(
                "start",
                trace_id=102,
                span_id=301,
                agent_name="conductor",
                timestamp="2026-01-01T00:00:01.000Z",
                data={"trace_boundary": "user_input", "session_id": "same-chat"},
            ),
        ]
    )

    assert [item["trace_id"] for item in stored] == [101, 102]
    assert stored[1]["agent_id"] == 1
    assert stored[1]["parent_agent_id"] is None
    assert stored[1]["parent_span_id"] is None
    assert storage.get_trace(101) is not None
    assert storage.get_trace(102) is not None
    storage.close()


def test_inferred_context_survives_storage_restart(tmp_path) -> None:
    path = tmp_path / "trace.sqlite3"
    storage = TraceStorage(path)
    storage.put_events(
        [
            event("start", trace_id=101, span_id=201),
            event(
                "start",
                trace_id=102,
                span_id=301,
                agent_name="collector",
                timestamp="2026-01-01T00:00:01.000Z",
            ),
        ]
    )
    storage.close()

    reopened = TraceStorage(path)
    stored = reopened.put_events(
        [
            event(
                "end",
                trace_id=102,
                span_id=301,
                agent_name="collector",
                timestamp="2026-01-01T00:00:02.000Z",
            )
        ]
    )
    assert stored[0]["trace_id"] == 101
    assert stored[0]["agent_id"] == 2
    assert reopened.get_trace(101)["spans"][1]["running"] is False
    reopened.close()


def test_server_links_child_after_parent_host_span_has_ended(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    llm_end = event(
        "end",
        trace_id=101,
        span_id=202,
        parent_span_id=201,
        sender="llm",
        timestamp="2026-01-01T00:00:01.000Z",
        tools_called=[{"name": "prepare_collector", "args": {}}],
    )
    stored = storage.put_events(
        [
            event("start", trace_id=101, span_id=201),
            event("end", trace_id=101, span_id=201, timestamp="2026-01-01T00:00:00.100Z"),
            llm_end,
            event(
                "start",
                trace_id=102,
                span_id=301,
                agent_name="collector",
                timestamp="2026-01-01T00:00:01.100Z",
            ),
        ]
    )

    child = stored[-1]
    assert child["trace_id"] == 101
    assert child["agent_id"] == 2
    assert child["parent_span_id"] == 201
    storage.close()


def test_newer_tool_call_beats_stale_unfinished_host_when_linking_child(tmp_path) -> None:
    storage = TraceStorage(tmp_path / "trace.sqlite3")
    stored = storage.put_events(
        [
            event("start", trace_id=101, span_id=201, timestamp="2026-01-01T00:00:00.000Z"),
            event(
                "start",
                trace_id=201,
                span_id=401,
                timestamp="2026-01-01T00:00:10.000Z",
                data={"trace_boundary": "user_input", "session_id": "new-turn"},
            ),
            event("end", trace_id=201, span_id=401, timestamp="2026-01-01T00:00:10.100Z"),
            event(
                "end",
                trace_id=201,
                span_id=402,
                parent_span_id=401,
                sender="llm",
                timestamp="2026-01-01T00:00:11.000Z",
                tools_called=[{"name": "prepare_collector", "args": {}}],
            ),
            event(
                "start",
                trace_id=202,
                span_id=501,
                agent_name="collector",
                timestamp="2026-01-01T00:00:11.100Z",
            ),
        ]
    )

    child = stored[-1]
    assert child["trace_id"] == 201
    assert child["parent_span_id"] == 401
    assert child["parent_agent_id"] == 1
    assert storage.get_trace(201)["agents"][-1]["agent_name"] == "collector"
    storage.close()


def test_next_lane_start_implicitly_bounds_an_unfinished_span() -> None:
    spans = assemble_spans(
        [
            event("start", span_id=201, timestamp="2026-01-01T00:00:00.000Z"),
            event("start", span_id=202, timestamp="2026-01-01T00:00:05.000Z"),
            event("end", span_id=202, timestamp="2026-01-01T00:00:06.000Z"),
        ]
    )

    assert spans[0]["ended_at"] == "2026-01-01T00:00:05.000Z"
    assert spans[0]["duration_ms"] == 5000
    assert spans[0]["running"] is False
