# aai-server for Python

The app's half of an AAI link, like `aai/server` in JavaScript. It needs Python
3.11 or later and nothing else.

```python
from aai_server import AaiError, RemoteConnection

remote = RemoteConnection()
link = remote.attach(socket.send_text)  # for each new, authenticated socket
link.receive(text)                      # for every frame that arrives
link.detach()                           # when the socket is gone

await remote.send({"threadId": "t", "turnId": "u", "messageId": "m", "text": "Hello"})
async for event in remote.events(after=saved_cursor):
    ...
```

Messages, receipts and events are plain dictionaries in the shapes of
`json-schema/`. Check them there before you trust their fields: the other side
is a program on someone's machine.

Use one `RemoteConnection` in one event loop. In an app with several processes,
the one that holds the socket owns it.

Tests, from the root of the repository: `node --run test:python`
