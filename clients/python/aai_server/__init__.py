"""The app's half of an AAI link. See README.md; the format is spec/v1/link.schema.json."""

from __future__ import annotations

import asyncio
import inspect
import json
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any

__all__ = ["AaiError", "Link", "RemoteConnection"]

LINK_PROTOCOL = 1
#: A request for events is repeated when it stays unanswered this long, in seconds.
_REPEAT = 60.0
_AWAY = "The client beside the assistant is not connected."

SendFrame = Callable[[str], "Awaitable[None] | None"]


class AaiError(Exception):
    """An error with a stable ``code`` (spec/v1/errors.schema.json).

    ``retryable``: the same call, unchanged, can succeed later."""

    def __init__(self, code: str, message: str, retryable: bool = False, issues: list[Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.issues = issues or []


class Link:
    """One transport, as the app that owns it sees it."""

    def __init__(self, owner: RemoteConnection, send: SendFrame) -> None:
        self._owner = owner
        self._send = send
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self._writer = asyncio.get_running_loop().create_task(self._write())

    def receive(self, frame: str) -> None:
        """Pass every frame from the client here, whole and in order."""
        if self._owner._link is self:
            self._owner._receive(frame)

    def detach(self) -> None:
        """Call it when the transport is gone. Nothing notices that by itself."""
        if self._owner._link is self:
            self._owner._link = None
            self._owner._ready = False
        self._writer.cancel()

    def _put(self, frame: dict[str, Any]) -> None:
        self._queue.put_nowait(json.dumps(frame))

    async def _write(self) -> None:
        # One writer, so that frames keep their order when ``send`` is a coroutine function.
        while True:
            frame = await self._queue.get()
            try:
                sent = self._send(frame)
                if inspect.isawaitable(sent):
                    await sent
            except Exception:  # A transport that fails to send is gone.
                self.detach()
                return


@dataclass(eq=False)
class _Call:
    frame: dict[str, Any]
    answer: asyncio.Future[dict[str, Any]]
    sent: bool = False


class RemoteConnection:
    """The connection that ``aai-client`` serves at the other end of a link.

    It keeps nothing durable. Calls wait for the link and carry on over the next one when it
    drops. After ``timeout`` seconds they raise ``unreachable`` when nothing was sent, or
    ``outcome_unknown`` when the answer is missing. Both are retryable: repeat the call with the
    same ids."""

    def __init__(self, *, timeout: float = 30.0) -> None:
        self._timeout = timeout
        self._pending: dict[str, _Call] = {}
        self._link: Link | None = None
        self._ready = False
        self._session: Any = None
        self._mismatch: AaiError | None = None
        self._info: dict[str, Any] | None = None
        self._closed = False

    # --- the link ------------------------------------------------------------

    def attach(self, send: SendFrame) -> Link:
        """Uses a new transport, in place of the previous one. Authenticate the client first.

        ``send`` may be a function or a coroutine function. Does nothing once closed."""
        link = Link(self, send)
        if self._closed:
            link.detach()
            return link
        if self._link is not None:
            self._link.detach()
        self._mismatch = None
        self._link = link
        link._put({"type": "hello", "protocol": LINK_PROTOCOL})
        return link

    def _send_frame(self, frame: dict[str, Any]) -> None:
        if self._link is not None:
            self._link._put(frame)

    def _transmit(self, call: _Call) -> None:
        if self._ready:
            call.sent = True
            self._send_frame(call.frame)

    def _receive(self, text: str) -> None:
        try:
            frame = json.loads(text)
        except (ValueError, RecursionError):
            return
        if not isinstance(frame, dict):
            return
        kind = frame.get("type")
        if kind == "hello":
            self._hello(frame)
        elif kind in ("result", "error") and isinstance(frame.get("id"), str) and isinstance(frame.get(kind), dict):
            self._send_frame({"type": "ack", "id": frame["id"]})
            call = self._pending.get(frame["id"])
            if call is None or call.answer.done():
                return
            if kind == "result":
                call.answer.set_result(frame["result"])
            else:
                call.answer.set_exception(_error(frame["error"]))

    def _hello(self, frame: dict[str, Any]) -> None:
        protocol, session = frame.get("protocol"), frame.get("session")
        if type(protocol) is not int:
            return
        if self._ready and session is not None and session == self._session:
            return
        self._session = session
        self._ready = protocol == LINK_PROTOCOL
        if self._ready:
            self._mismatch = None
            for call in list(self._pending.values()):
                self._transmit(call)
            return
        self._mismatch = AaiError("unreachable", f"The client uses link version {protocol} and this app uses {LINK_PROTOCOL}. Update the older one.")
        self._fail_pending(self._mismatch)

    def _fail_pending(self, error: AaiError) -> None:
        for call in list(self._pending.values()):
            if not call.answer.done():
                call.answer.set_exception(error)

    # --- calls ---------------------------------------------------------------

    def _start(self, method: str, params: dict[str, Any]) -> _Call:
        if self._closed:
            raise _closed()
        if self._mismatch is not None:
            raise self._mismatch
        frame = {"type": "call", "id": str(uuid.uuid4()), "method": method, "params": params}
        call = _Call(frame, asyncio.get_running_loop().create_future())
        self._pending[frame["id"]] = call
        self._transmit(call)
        return call

    async def _call(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        call = self._start(method, params)
        try:
            async with asyncio.timeout(self._timeout):
                return await call.answer
        except TimeoutError:
            if call.sent:
                raise AaiError("outcome_unknown", f'The client did not answer "{method}" in time, so it may have happened. Repeat the call with the same ids.', True) from None
            raise AaiError("unreachable", _AWAY, True) from None
        finally:
            del self._pending[call.frame["id"]]

    async def describe(self) -> dict[str, Any]:
        """What the connection can do now. ``unreachable`` while the client is away."""
        if self._info is not None and not self._closed and not self._ready:
            return self._offline(self._info)
        try:
            self._info = await self._call("describe", {})
            return self._info
        except AaiError as error:
            if self._info is not None and error.code in ("unreachable", "outcome_unknown"):
                return self._offline(self._info)
            raise

    def _offline(self, info: dict[str, Any]) -> dict[str, Any]:
        if info.get("reachability") == "revoked":
            return info
        return {**info, "reachability": "unreachable", "reason": self._mismatch.message if self._mismatch else _AWAY}

    async def send(self, message: dict[str, Any]) -> dict[str, Any]:
        """Safe to repeat: the same ``messageId`` with the same content sends nothing new."""
        return await self._call("send", message)

    async def respond(self, response: dict[str, Any]) -> dict[str, Any]:
        """Answers a ``request.opened`` event. Safe to repeat with the same ``responseKey``."""
        return await self._call("respond", response)

    async def cancel(self, turn_id: str) -> dict[str, Any]:
        """Stops one turn and says what was really stopped."""
        return await self._call("cancel", {"turnId": turn_id})

    async def disconnect(self) -> None:
        """Ends the relationship with the assistant for good."""
        await self._call("disconnect", {})

    async def events(self, after: str | None = None) -> AsyncIterator[dict[str, Any]]:
        """Stored events after the cursor ``after``, then live ones, until :meth:`close`.

        Save the cursor together with whatever you derive from the event. To stop early, cancel
        the task that reads, or close the generator (``contextlib.aclosing``)."""
        stream = str(uuid.uuid4())
        try:
            while not self._closed:
                params = {"stream": stream} if after is None else {"stream": stream, "after": after}
                call = self._start("events", params)
                try:
                    while not (await asyncio.wait({call.answer}, timeout=_REPEAT))[0]:
                        self._transmit(call)
                    batch = call.answer.result().get("events")
                except AaiError:
                    if self._closed:
                        return
                    raise
                finally:
                    del self._pending[call.frame["id"]]
                    call.answer.cancel()
                if not isinstance(batch, list) or not all(isinstance(event, dict) and isinstance(event.get("type"), str) for event in batch):
                    raise AaiError("provider_error", "The client sent invalid events.")
                for event in batch:
                    if self._closed:
                        return
                    yield event
                    if isinstance(event.get("cursor"), str):
                        after = event["cursor"]
        finally:
            self._send_frame({"type": "stop", "stream": stream})

    async def close(self) -> None:
        """Ends calls and streams here. The assistant's own connection stays open."""
        self._closed = True
        self._fail_pending(_closed())
        # Streams say stop first.
        for _ in range(3):
            await asyncio.sleep(0)
        if self._link is not None:
            self._link.detach()


def _closed() -> AaiError:
    return AaiError("connection_closed", "This connection object was closed.")


def _error(data: dict[str, Any]) -> AaiError:
    code, message, issues = data.get("code"), data.get("message"), data.get("issues")
    if not isinstance(code, str) or not isinstance(message, str):
        return AaiError("provider_error", "The client reported an error that this version does not know.")
    return AaiError(code, message, data.get("retryable") is True, issues if isinstance(issues, list) else None)
