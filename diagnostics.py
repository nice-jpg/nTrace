"""Bounded, content-free diagnostics for telemetry failures."""

import json
import traceback

from pydantic import ValidationError

REASONS = {
    "Snapshot expansion limit exceeded", "Invalid snapshot reference",
    "Snapshot content hash mismatch", "Referenced context snapshot is missing",
}


def event_ids(events):
    """Only protocol identifiers, never arbitrary event contents."""
    return [{key: value for key in ("trace_id", "span_id", "sender", "type")
             if (value := event.get(key)) is not None
             and (type(value) is int or value in ("host", "llm", "tool", "start", "end"))}
            for event in events[:64] if isinstance(event, dict)]


def validation_errors(errors):
    # Do not include input, ctx, or msg (custom validators may embed input there).
    return [{"loc": [str(part)[:80] for part in item.get("loc", ())[:12]],
             "type": str(item.get("type", "unknown"))[:80]} for item in errors[:20]]


def exception_detail(error):
    result = {"error_type": type(error).__name__}
    if isinstance(error, ValidationError):
        result["validation_errors"] = validation_errors(error.errors(include_input=False, include_context=False))
    elif str(error) in REASONS:
        result["reason"] = str(error)
    return result


def stack_frames(error):
    # format_exception would append the potentially sensitive exception message.
    return [{"file": frame.filename, "line": frame.lineno, "function": frame.name}
            for frame in traceback.extract_tb(error.__traceback__)[-16:]]


def response_detail(error):
    """Read at most 8 KiB before closing an HTTPError; never log arbitrary bodies."""
    try:
        body = error.read(8193)
        result = {"response_truncated": len(body) > 8192}
        request_id = error.headers.get("X-NTrace-Request-ID", "") if error.headers else ""
        if request_id.isalnum():
            result["request_id"] = request_id[:80]
        if len(body) > 8192:
            return result
        packet = json.loads(body)
        detail = packet.get("detail") if isinstance(packet, dict) else None
        if isinstance(detail, list):
            result["validation_errors"] = validation_errors(detail)
        elif isinstance(detail, dict):
            for key in ("error_type", "request_id", "sqlite_errorname"):
                value = detail.get(key)
                if isinstance(value, str) and value.replace("_", "").isalnum():
                    result[key] = value[:80]
            if detail.get("reason") in REASONS:
                result["reason"] = detail["reason"]
            if isinstance(detail.get("validation_errors"), list):
                result["validation_errors"] = validation_errors(detail["validation_errors"])
        else:
            result["response_body"] = "omitted (unstructured or unrecognized)"
        return result
    except Exception as read_error:
        return {"response_read_error": type(read_error).__name__}
