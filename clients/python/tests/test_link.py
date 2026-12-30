"""The Python half against the real client program and, for odd cases, a scripted one."""

from __future__ import annotations

import asyncio
import json
import os
import random
import tempfile
import unittest
from contextlib import aclosing
from pathlib import Path
from typing import Any, Callable

from aai_server import AaiError, RemoteConnection

ROOT = Path(__file__).resolve().parents[3]
CLIENT = [os.path.abspath(os.environ["AAI_CLIENT"])] if "AAI_CLIENT" in os.environ else ["node", str(ROOT / "src/node/aai-client.ts")]
PIPES = {"stdin": asyncio.subprocess.PIPE, "stdout": asyncio.subprocess.PIPE}


def message(n: int, text: str = "") -> dict[str, Any]:
    return {"threadId": "t", "turnId": f"turn-{n}", "messageId": f"m-{n}", "text": text or f"Request {n} é😀"}


def ended(event: dict[str, Any], turn: int, state: str = "completed") -> bool:
    return event["type"] == "turn.updated" and event["turnId"] == f"turn-{turn}" and event["state"] == state


class Program:
    """An echoing assistant with the real client program beside it, and a relay that can lose frames."""

    def __init__(self, breaks: Callable[[], bool] = lambda: False) -> None:
        self.breaks = breaks
        self.losses = 0
        self.remote = RemoteConnection(timeout=10)
        self.link: Any = None
        self.given: list[str] = []

    async def __aenter__(self) -> Program:
        self.folder = tempfile.TemporaryDirectory()
        self.assistant = await asyncio.create_subprocess_exec("node", str(ROOT / "test/echo-assistant.ts"), **PIPES)
        url = (await self.assistant.stdout.readline()).decode().strip()
        self.client = await asyncio.create_subprocess_exec(*CLIENT, **PIPES, limit=2**24)
        config = {"adapter": "openclaw", "connectionId": "c", "store": f"{self.folder.name}/c.db", "url": url, "auth": {"token": "t"}}
        self.client.stdin.write(json.dumps(config).encode() + b"\n")
        self.connect()
        self.tasks = [asyncio.create_task(self.pump()), asyncio.create_task(self.watch())]
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.remote.close()
        for task in self.tasks:
            task.cancel()
        for process in (self.client, self.assistant):
            process.stdin.close()
            assert await process.wait() == 0
        self.folder.cleanup()

    def connect(self) -> None:
        self.link = self.remote.attach(self.to_client)

    def lost(self) -> bool:
        if self.link is None:
            return True
        if not self.breaks():
            return False
        self.losses += 1
        self.link.detach()
        self.link = None
        asyncio.get_running_loop().call_later(0.003, self.connect)
        return True

    async def to_client(self, frame: str) -> None:
        await asyncio.sleep(0)
        if not self.lost():
            self.client.stdin.write(frame.encode() + b"\n")

    async def pump(self) -> None:
        while line := await self.client.stdout.readline():
            if not self.lost():
                self.link.receive(line.decode())

    async def watch(self) -> None:
        while line := await self.assistant.stdout.readline():
            self.given.append(json.loads(line))


class LinkTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.unhandled: list[dict[str, Any]] = []
        asyncio.get_running_loop().set_exception_handler(lambda _, context: self.unhandled.append(context))

    async def asyncTearDown(self) -> None:
        import gc

        gc.collect()
        await asyncio.sleep(0)
        self.assertEqual(self.unhandled, [])

    async def exchange(self, program: Program, count: int) -> list[dict[str, Any]]:
        async def read() -> list[dict[str, Any]]:
            seen = []
            async with aclosing(program.remote.events()) as events:
                async for event in events:
                    seen.append(event)
                    if ended(event, count):
                        return seen
            raise AssertionError("the events ended early")

        reading = asyncio.create_task(read())
        for n in range(1, count + 1):
            self.assertEqual((await program.remote.send(message(n)))["turnId"], f"turn-{n}")
        async with asyncio.timeout(20):
            return [event for event in await reading if event["type"] != "message.partial"]

    async def test_loses_and_repeats_nothing_over_a_failing_link(self) -> None:
        async def one(seed: int) -> int:
            chance = random.Random(seed)
            async with Program(lambda: chance.random() < 1 / 6) as program:
                events = await self.exchange(program, 8)
                self.assertEqual([event["text"] for event in events if event["type"] == "message.final"], [f"Answer to {message(n)['text']}" for n in range(1, 9)])
                cursors = [event["cursor"] for event in events]
                self.assertEqual(cursors, sorted(set(cursors)))
                self.assertEqual(program.given, [message(n)["text"] for n in range(1, 9)])
                return program.losses

        self.assertGreater(sum(await asyncio.gather(*(one(seed) for seed in range(4)))), 8)

    async def test_calls_errors_and_replay(self) -> None:
        async with Program() as program:
            remote = program.remote
            events = await self.exchange(program, 2)
            self.assertIn((await remote.describe())["reachability"], ("reachable", "unknown"))
            self.assertTrue((await remote.send(message(1)))["duplicate"])
            async with aclosing(remote.events(after=events[-2]["cursor"])) as rest:
                self.assertEqual(await anext(rest), events[-1])
            for code, call in [("message_conflict", remote.send(message(1, "Other"))), ("validation", remote.send({"text": 1})), ("turn_not_found", remote.cancel("none"))]:
                with self.assertRaises(AaiError) as caught:
                    await call
                self.assertEqual(caught.exception.code, code)
            await remote.send(message(3, "please wait"))
            async for event in remote.events(after=events[-1]["cursor"]):
                if ended(event, 3, "accepted"):
                    break
            self.assertEqual((await remote.cancel("turn-3"))["result"], "provider_stopped")
            await remote.disconnect()
            self.assertEqual((await remote.describe())["reachability"], "revoked")

    async def test_away_unanswered_and_other_versions(self) -> None:
        sent: list[dict[str, Any]] = []
        remote = RemoteConnection(timeout=0.05)
        with self.assertRaises(AaiError) as caught:
            await remote.send(message(1))
        self.assertEqual((caught.exception.code, caught.exception.retryable), ("unreachable", True))
        link = remote.attach(lambda frame: sent.append(json.loads(frame)))
        for junk in ("", "{", "null", "[]", '{"type":"hello"}', '{"type":"result","id":1,"result":{}}', '{"type":"later"}'):
            link.receive(junk)
        hello = json.dumps({"type": "hello", "protocol": 1, "session": "s"})
        link.receive(hello)
        with self.assertRaises(AaiError) as caught:
            await remote.send(message(1))
        self.assertEqual((caught.exception.code, caught.exception.retryable), ("outcome_unknown", True))

        describing = asyncio.create_task(remote.describe())
        await asyncio.sleep(0.01)
        link.receive(hello)  # The same session again: nothing is repeated.
        await asyncio.sleep(0)
        calls = [frame for frame in sent if frame["type"] == "call" and frame["method"] == "describe"]
        self.assertEqual(len(calls), 1)
        link.receive(json.dumps({"type": "result", "id": calls[0]["id"], "result": {"reachability": "reachable"}}))
        self.assertEqual(await describing, {"reachability": "reachable"})
        await asyncio.sleep(0.01)
        self.assertEqual(sent[-1], {"type": "ack", "id": calls[0]["id"]})
        link.detach()
        self.assertEqual((await remote.describe())["reachability"], "unreachable")

        fresh: list[dict[str, Any]] = []
        newer = remote.attach(lambda frame: fresh.append(json.loads(frame)))
        link.receive(hello)  # From the replaced link.
        self.assertEqual((await remote.describe())["reachability"], "unreachable")
        await asyncio.sleep(0.01)
        self.assertEqual([frame["type"] for frame in fresh], ["hello"])
        newer.receive(json.dumps({"type": "hello", "protocol": 2}))
        with self.assertRaises(AaiError) as caught:
            await remote.send(message(1))
        self.assertEqual((caught.exception.code, caught.exception.retryable), ("unreachable", False))
        await remote.close()

    async def test_close_and_cancel_end_everything(self) -> None:
        sent: list[dict[str, Any]] = []
        remote = RemoteConnection()
        link = remote.attach(lambda frame: sent.append(json.loads(frame)))
        link.receive(json.dumps({"type": "hello", "protocol": 1}))

        async def read() -> int:
            return len([event async for event in remote.events()])

        stopped, reading, sending = asyncio.create_task(read()), asyncio.create_task(read()), asyncio.create_task(remote.send(message(1)))
        await asyncio.sleep(0.01)
        stopped.cancel()
        await asyncio.wait({stopped})
        await asyncio.sleep(0.01)
        self.assertEqual([frame["type"] for frame in sent].count("stop"), 1)
        await remote.close()
        self.assertEqual(await reading, 0)
        with self.assertRaises(AaiError) as caught:
            await sending
        self.assertEqual(caught.exception.code, "connection_closed")
        remote.attach(lambda _: self.fail("a closed connection sent something"))
        await asyncio.sleep(0.01)

        def broken(_: str) -> None:
            raise OSError("gone")

        failing = RemoteConnection(timeout=0.02)
        failing.attach(broken)
        with self.assertRaises(AaiError) as caught:
            await failing.send(message(1))
        self.assertEqual(caught.exception.code, "unreachable")


if __name__ == "__main__":
    unittest.main()
