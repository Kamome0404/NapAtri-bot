# SPDX-License-Identifier: AGPL-3.0-or-later
"""Run the installed AstrBot SDK's Agent on an explicit, bounded tool capability set."""
from __future__ import annotations

import asyncio
import json
from contextlib import aclosing
from dataclasses import dataclass

from jsonschema import Draft202012Validator
from mcp.types import CallToolResult, TextContent
from referencing import Registry
from astrbot.core.agent.hooks import BaseAgentRunHooks
from astrbot.core.agent.message import Message
from astrbot.core.agent.runners.tool_loop_agent_runner import ToolLoopAgentRunner
from astrbot.core.agent.tool import ToolSet
from astrbot.core.provider.entities import ProviderRequest
from astrbot.core.astr_agent_runtime.tools.computer_tools.fs import FileReadTool, FileWriteTool
from native_artifacts import ScopedFileReadTool, ScopedFileWriteTool
from native_public_tools import ScopedPublicPageTool, WEB_TYPES
from native_registered_tools import ScopedRegisteredTool

PROTOCOL = "napatri-scoped-sdk-agent-v1"
MAX_MODEL_CALLS = 3
MAX_TOOL_CALLS = 2
MAX_CONTEXT_BYTES = 75000
MAX_RESULT_BYTES = 16000
MAX_TOOL_SCHEMA_BYTES = 64000
MAX_TOOL_DEFINITIONS = 128  # Existing completion transport uses OpenAI tool descriptors.
FILE_CAPABILITIES = {FileReadTool: "astrbot_file_read_tool", FileWriteTool: "astrbot_file_write_tool"}
ISSUED_TOOL_TYPES = (ScopedFileReadTool, ScopedFileWriteTool, ScopedPublicPageTool, ScopedRegisteredTool)
EMPTY_SCHEMA_REGISTRY = Registry()


class ScopedAgentError(ValueError):
    pass


def declared_capabilities(value, supported):
    """Only an actual official tool type opts in; a matching name is not authority."""
    if value is None or type(value) is ToolSet and value.empty():
        return ()
    if type(value) is not ToolSet or len(value.tools) > len(supported):
        return None
    names = []
    for tool in value.tools:
        expected = supported.get(type(tool))
        if (not expected or tool.name != expected or tool.active is not True or tool.handler is not None
                or tool.is_background_task or expected in names):
            return None
        names.append(expected)
    return tuple(names)


def declared_file_capabilities(value):
    return declared_capabilities(value, FILE_CAPABILITIES)


def declared_resource_capabilities(value):
    names = declared_capabilities(value, {**FILE_CAPABILITIES, **WEB_TYPES})
    if names is not None and sum(name in WEB_TYPES.values() for name in names) > 1:
        return None  # Do not conflate multiple independent extraction providers.
    return names


def validate_text_context(contexts):
    if not isinstance(contexts, (list, tuple)) or len(contexts) > 44:
        raise ScopedAgentError("Agent context exceeds the verified scope")
    rows = []
    for row in contexts:
        if isinstance(row, Message):
            obj = row.model_dump(mode="json", exclude_none=True)
        elif type(row) is dict:  # Official SDK's modality sanitizer yields dicts.
            obj = row
        else:
            raise ScopedAgentError("Agent runner returned an untyped context row")
        kind, content = obj.get("role"), obj.get("content")
        if kind not in ("system", "user", "assistant", "tool"):
            raise ScopedAgentError("Unsupported agent context role")
        if isinstance(content, list):
            if any(not isinstance(part, dict) or part.get("type") not in ("text", "think") for part in content):
                raise ScopedAgentError("Unverified Agent media cannot leave the host")
        elif content is not None and not isinstance(content, str):
            raise ScopedAgentError("Unsupported agent context content")
        rows.append(obj)
    if len(json.dumps(rows, ensure_ascii=False).encode("utf-8")) > MAX_CONTEXT_BYTES:
        raise ScopedAgentError("Agent context exceeds the verified byte budget")


class LimitedProvider:
    """Reuse the SDK's OpenAI serialization and parsing, not its outer retry loop."""
    def __init__(self, provider, tools, current):
        self.sdk = provider
        self.model = provider.get_model()
        self.provider_config = {"id": provider.provider_config["id"], "modalities": ["text", "tool_use"]}
        self.current = current
        self.tools = {tool.name: tool for tool in tools.tools}
        self.calls = 0

    def get_model(self):
        return self.model

    async def text_chat(self, *, func_tool=None, contexts=None, model=None, **_):
        if self.current() is not True or self.calls >= MAX_MODEL_CALLS or model not in (None, self.model):
            raise ScopedAgentError("The verified Agent model budget or scope has expired")
        if func_tool is not None and any(self.tools.get(tool.name) is not tool for tool in func_tool.tools):
            raise ScopedAgentError("Agent model request tried to add an ungranted tool")
        validate_text_context(contexts)
        payload, _ = await self.sdk._prepare_chat_payload(prompt=None, contexts=contexts, model=self.model)
        if self.current() is not True:
            raise ScopedAgentError("The original Agent scope has expired")
        payload["max_tokens"] = 900
        self.calls += 1
        # Use the plugin host's existing SDK client and current NapAtri endpoint;
        # no fallback provider, no higher-level key/model retry, no raw HTTP action.
        try:
            return await self.sdk._query(payload, func_tool, request_max_retries=1)
        except Exception as error:
            raise ScopedAgentError("The configured Agent model request did not complete: " + type(error).__name__) from None


def tool_result(value, error=False):
    return CallToolResult(content=[TextContent(type="text", text=value)], isError=error)


def sized_json(value, limit):
    try:
        return len(json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")) <= limit
    except (TypeError, ValueError, UnicodeError, RecursionError):
        return False


def valid_arguments(tool, args):
    if not sized_json(args, MAX_RESULT_BYTES):
        return False
    # Tool schema references must resolve locally. Argument validation is not
    # an additional network action selected by the model or schema text.
    try:
        return Draft202012Validator(tool.parameters, registry=EMPTY_SCHEMA_REGISTRY).is_valid(args)
    except Exception:
        return False


class ScopedExecutor:
    def __init__(self, tools, context, current):
        self.tools = {tool.name: tool for tool in tools.tools}
        self.context = context
        self.current = current
        self.attempted = self.completed = self.public_reads = 0

    async def execute(self, tool, run_context, **tool_args):
        if (self.current() is not True or self.attempted >= MAX_TOOL_CALLS or run_context is not self.context
                or getattr(run_context.context, "send_to_user", False) is not False
                or self.tools.get(tool.name) is not tool or type(tool) not in ISSUED_TOOL_TYPES
                or not valid_arguments(tool, tool_args)):
            yield tool_result("The original Agent scope does not allow this tool call.", True)
            return
        self.attempted += 1
        value = await tool.call(run_context, **tool_args)
        if type(tool) is ScopedRegisteredTool:
            if self.current() is not True or not isinstance(value, CallToolResult):
                yield tool_result("The registered tool scope is no longer current.", True)
                return
            # For plugin callbacks this counts a returned value, not a
            # verified platform write or a proof about the returned content.
            self.completed += int(not value.isError)
            yield value
            return
        if self.current() is not True or not isinstance(value, str) or len(value.encode("utf-8")) > MAX_RESULT_BYTES:
            yield tool_result("Tool result was not confirmed in the original scope.", True)
            return
        try:
            result = json.loads(value)
            if type(tool) is ScopedPublicPageTool:
                verified = (result.get("state") == "read" and result.get("kind") == "public_page"
                            and result.get("backend") == "napatri_static_public_read")
                self.public_reads += int(verified)
            else:
                verified = result.get("state") in ("read", "saved")
        except (ValueError, AttributeError):
            verified = False
        self.completed += int(verified)
        yield tool_result(value if verified else "The original scoped tool operation was denied.", not verified)


class ScopedHooks(BaseAgentRunHooks):
    def __init__(self, callback):
        self.callback = callback
        self.begin = self.starts = self.ends = self.done = 0

    async def on_agent_begin(self, context):
        self.begin += 1

    async def on_tool_start(self, context, tool, tool_args):
        self.starts += 1
        if self.callback:
            await self.callback("start", tool, tool_args, None)

    async def on_tool_end(self, context, tool, tool_args, tool_result):
        self.ends += 1
        if self.callback:
            await self.callback("end", tool, tool_args, tool_result)

    async def on_agent_done(self, context, response):
        self.done += 1  # Execution end is not a message send or a delivery hook.


@dataclass(frozen=True)
class ScopedResult:
    response: object
    context: object
    model_calls: int
    tool_calls: int
    tool_completed: int
    hooks: tuple[int, int, int, int]
    public_reads: int


def scoped_request(original, tools):
    # Validate before calling SDK reset: its media assembly can itself read I/O.
    if (type(original) is not ProviderRequest or original.image_urls or original.audio_urls
            or original.extra_user_content_parts or original.conversation or original.tool_calls_result or original.func_tool
            or not isinstance(original.prompt, str) or not original.prompt.strip() or not isinstance(original.system_prompt, str)):
        raise ScopedAgentError("The Agent entry requires the original verified text request")
    rows = original.contexts or []
    if not isinstance(rows, list) or any(type(row) is not dict or set(row) != {"role", "content"}
            or row["role"] not in ("system", "user", "assistant") or not isinstance(row["content"], str) for row in rows):
        raise ScopedAgentError("Only the original text context may enter the Agent")
    validate_text_context([*rows, {"role":"system","content":original.system_prompt}, {"role":"user","content":original.prompt}])
    return ProviderRequest(prompt=original.prompt, system_prompt=original.system_prompt, contexts=[dict(row) for row in rows],
                           session_id=original.session_id, model=original.model, func_tool=tools)


async def run_scoped_agent(*, provider, original, tools, context, current, callback=None):
    if (not 1 <= len(tools.tools) <= MAX_TOOL_DEFINITIONS or current() is not True
            or any(type(tool) not in ISSUED_TOOL_TYPES or tool.handler is not None or tool.original_context is not context for tool in tools.tools)
            or len({tool.name for tool in tools.tools}) != len(tools.tools)
            or not sized_json([(tool.name, tool.description, tool.parameters) for tool in tools.tools], MAX_TOOL_SCHEMA_BYTES)):
        raise ScopedAgentError("The original scope did not issue this Agent tool set")
    runner = ToolLoopAgentRunner()
    client = LimitedProvider(provider, tools, current)
    executor = ScopedExecutor(tools, context, current)
    hooks = ScopedHooks(callback)
    # Do not let the SDK alter the original request or persist tool overflow.
    request = scoped_request(original, tools)
    await runner.reset(provider=client, request=request, run_context=context, tool_executor=executor, agent_hooks=hooks,
                       streaming=False, tool_schema_mode="full", max_context_tokens=0, request_max_retries=1)
    async with aclosing(runner.step_until_done(2)) as stream:
        async for _ in stream:
            if current() is not True:
                raise ScopedAgentError("The verified Agent run was revoked")
    final = runner.get_final_llm_resp()
    if current() is not True or context.run_end_reason not in ("completed", "max_steps") or not final or final.role != "assistant":
        raise ScopedAgentError("The scoped Agent did not complete a real model reply")
    return ScopedResult(final, context, client.calls, executor.attempted, executor.completed,
                        (hooks.begin, hooks.starts, hooks.ends, hooks.done), executor.public_reads)
