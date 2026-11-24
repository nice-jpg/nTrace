"""LangChain middleware endpoints for host and model spans."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable
from typing import Any

from langchain.agents.middleware.types import (
    AgentMiddleware,
    AgentState,
    ModelRequest,
    ModelResponse,
    ToolCallRequest,
)
from langchain_core.messages import BaseMessage, ToolMessage
from langgraph.types import Command

from .events import (
    json_value,
    normalize_token_usage,
    tool_calls,
    user_inputs,
)
from .trace import NTrace


def _messages(state: AgentState) -> list[BaseMessage]:
    return list(state.get("messages") or [])


class NTraceMiddleware(AgentMiddleware, ABC):
    """Public stage interface. All telemetry goes through the fail-open sender."""

    @property
    @abstractmethod
    def sender(self) -> str:
        """The lane owned by this stage."""

    def __init__(self, trace: NTrace) -> None:
        self.trace = trace

    def _send(self, **payload: Any) -> None:
        try:
            self.trace.emit(**{"sender": self.sender, "system_prompt": None,
                               "user_inputs": [], **payload})
        except Exception:
            # Observability must not change execution or replace a business error.
            return


class LLMTraceMiddleware(NTraceMiddleware):
    sender: str = "llm"
    host_boundary: HostTraceMiddleware | None = None

    def wrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], ModelResponse],
    ) -> ModelResponse:
        self.trace.ensure_binding()
        span_id = self.trace.next_span_id()
        self._emit_model_start(request, span_id)
        try:
            response = handler(request)
        except BaseException as error:
            self._emit_model_error(request, span_id, error)
            raise
        self._emit_model_end(request, response, span_id)
        return response

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse:
        self.trace.ensure_binding()
        span_id = self.trace.next_span_id()
        self._emit_model_start(request, span_id)
        try:
            response = await handler(request)
        except BaseException as error:
            self._emit_model_error(request, span_id, error)
            raise
        self._emit_model_end(request, response, span_id)
        return response

    def _emit_model_start(self, request: ModelRequest, span_id: int) -> None:
        if self.host_boundary is not None and self.trace.active_host_span_id is not None:
            self.host_boundary.finish_before_model(request.state)
        binding = self.trace.current_binding
        if binding is None:
            return
        self._send(event_type="start", span_id=span_id, parent_span_id=self.trace.latest_host_span_id,
                   system_prompt=request.system_prompt)

    def _emit_model_end(self, request: ModelRequest, response: ModelResponse, span_id: int) -> None:
        binding = self.trace.current_binding
        if binding is None:
            return
        result = list(response.result)
        self._send(event_type="end", span_id=span_id, parent_span_id=self.trace.latest_host_span_id,
                   user_inputs=user_inputs([*request.messages, *result]),
                   output=json_value(result), token_usage=normalize_token_usage(result),
                   tools_called=tool_calls(result))

    def _emit_model_error(self, request: ModelRequest, span_id: int, error: BaseException) -> None:
        binding = self.trace.current_binding
        if binding is None:
            return
        self._send(event_type="end", span_id=span_id, parent_span_id=self.trace.latest_host_span_id,
                   user_inputs=user_inputs(request.messages),
                   data={"error_type": type(error).__name__, "error": str(error)})


class HostTraceMiddleware(NTraceMiddleware):
    sender: str = "host"
    defer_model_boundary = False

    def before_agent(self, state: AgentState, runtime: Any) -> None:
        binding, span_id = self.trace.begin_host_span()
        self._send(event_type="start", span_id=span_id, parent_span_id=binding.parent_span_id,
                   data={"state": json_value({key: value for key, value in state.items() if key != "messages"})})

    async def abefore_agent(self, state: AgentState, runtime: Any) -> None:
        self.before_agent(state, runtime)

    def before_model(self, state: AgentState, runtime: Any) -> None:
        if self.defer_model_boundary:
            if self.trace.active_host_span_id is None:
                self.before_agent(state, runtime)
            return
        self.finish_before_model(state)

    def finish_before_model(self, state: AgentState) -> None:
        host = self.trace.finish_host_span()
        if host is None:
            # Later graph iterations still capture their own pre-model state.
            self.before_agent(state, None)
            host = self.trace.finish_host_span()
        assert host is not None
        binding, span_id = host
        self._send(event_type="end", span_id=span_id, parent_span_id=binding.parent_span_id,
                   data={"state": json_value({key: value for key, value in state.items() if key != "messages"}),
                         **({"state_window_status": "complete"} if self.defer_model_boundary else {})})

    async def abefore_model(self, state: AgentState, runtime: Any) -> None:
        self.before_model(state, runtime)

    def after_model(self, state: AgentState, runtime: Any) -> None:
        messages = _messages(state)
        if messages and tool_calls(messages[-1:]):
            # Tool execution prepares the next model call's state.
            self.before_agent(state, runtime)

    async def aafter_model(self, state: AgentState, runtime: Any) -> None:
        self.after_model(state, runtime)

    def after_agent(self, state: AgentState, runtime: Any) -> None:
        pending = self.trace.finish_host_span()
        if pending is not None:
            binding, span_id = pending
            self._send(event_type="end", span_id=span_id, parent_span_id=binding.parent_span_id,
                       data={"state": json_value({key: value for key, value in state.items() if key != "messages"}),
                             "model_skipped": True,
                             **({"state_window_status": "terminal"} if self.defer_model_boundary else {})})

    async def aafter_agent(self, state: AgentState, runtime: Any) -> None:
        self.after_agent(state, runtime)


class ToolTraceMiddleware(NTraceMiddleware):
    sender: str = "tool"

    def _start(self, request: ToolCallRequest) -> tuple[int, int | None]:
        self.trace.ensure_binding()
        span_id, parent = self.trace.next_span_id(), self.trace.latest_host_span_id
        tools = []
        try:
            if request.tool is not None:
                tools = [{"name": request.tool.name, "description": request.tool.description,
                          "parameters": request.tool.tool_call_schema.model_json_schema()
                          if not isinstance(request.tool.tool_call_schema, dict) else request.tool.tool_call_schema}]
        except Exception:
            # Missing/invalid schema must never prevent the actual tool invocation.
            pass
        self._send(event_type="start", span_id=span_id, parent_span_id=parent,
                   tools_called=[json_value(request.tool_call)], tools=tools)
        return span_id, parent

    def wrap_tool_call(self, request: ToolCallRequest,
                       handler: Callable[[ToolCallRequest], ToolMessage | Command]) -> ToolMessage | Command:
        span_id, parent = self._start(request)
        try:
            result = handler(request)
        except BaseException as error:
            self._send(event_type="end", span_id=span_id, parent_span_id=parent,
                       data={"error_type": type(error).__name__, "error": str(error)})
            raise
        self._send(event_type="end", span_id=span_id, parent_span_id=parent,
                   tool_call_results=[json_value(result)])
        return result

    async def awrap_tool_call(self, request: ToolCallRequest,
                             handler: Callable[[ToolCallRequest], Awaitable[ToolMessage | Command]]) -> ToolMessage | Command:
        span_id, parent = self._start(request)
        try:
            result = await handler(request)
        except BaseException as error:
            self._send(event_type="end", span_id=span_id, parent_span_id=parent,
                       data={"error_type": type(error).__name__, "error": str(error)})
            raise
        self._send(event_type="end", span_id=span_id, parent_span_id=parent,
                   tool_call_results=[json_value(result)])
        return result


def createNTraceHostMiddleware(trace: NTrace) -> NTraceMiddleware:
    return HostTraceMiddleware(trace)


def createNTraceLLMMiddleware(trace: NTrace) -> NTraceMiddleware:
    return LLMTraceMiddleware(trace)


def createNTraceToolMiddleware(trace: NTrace) -> NTraceMiddleware:
    return ToolTraceMiddleware(trace)



__all__ = [
    "NTraceMiddleware", "HostTraceMiddleware", "LLMTraceMiddleware", "ToolTraceMiddleware",
    "createNTraceHostMiddleware", "createNTraceLLMMiddleware", "createNTraceToolMiddleware",
]
