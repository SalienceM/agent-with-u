"""本机合成流回放。python -m scripts.profile_stream_delivery，无磁盘数据或外部连接。"""
import asyncio
import json
import math
from statistics import median
from time import perf_counter
from types import SimpleNamespace

from src.backend.base import StreamDelta
from src.backend.bridge_ws import BridgeWS
from src.backend.relay import RelayClientTransport, RelayLink


async def measure(windows: int, relay: bool, slow: bool) -> dict:
    bridge = BridgeWS.__new__(BridgeWS)
    bridge._active_sessions = {"fixture": SimpleNamespace(owner_id="local")}
    emitted: list[float] = []
    queue_ms: list[float] = []
    delivered_ms: list[float] = []
    sequence: dict[str, list[int]] = {}
    complete = asyncio.Event()

    class Receiver:
        identity_src = "loopback"

        def __init__(self, client: str) -> None:
            self.client = client

        async def send(self, payload: str) -> None:
            arrived = perf_counter()
            frame = json.loads(payload)
            client = frame["cid"] if relay else self.client
            if relay:
                frame = json.loads(frame["msg"])
            event = json.loads(frame["data"])
            seq = event["streamSequence"]
            queue_ms.append((arrived - emitted[seq - 1]) * 1000)
            # 模拟有序接收后产生背压。并发发送者结束等待的顺序不代表接收顺序。
            sequence.setdefault(client, []).append(seq)
            if slow and client == "0":
                await asyncio.sleep(.002)
            delivered_ms.append((perf_counter() - emitted[seq - 1]) * 1000)
            if len(delivered_ms) == 30 * windows:
                complete.set()

    if relay:
        link = RelayLink(bridge, "", "fixture", "fixture", "")
        link._ws = Receiver("")
        bridge._clients = {RelayClientTransport(str(i), link, identity="local") for i in range(windows)}
    else:
        bridge._clients = {Receiver(str(i)) for i in range(windows)}
    for i in range(30):
        emitted.append(perf_counter())
        bridge._emit_delta(StreamDelta("fixture", "turn", "done" if i == 29 else "text_delta", text="x" * 32))
    burst_ms = (perf_counter() - emitted[0]) * 1000
    await asyncio.wait_for(complete.wait(), 10)
    assert len(sequence) == windows and all(s == list(range(1, 31)) for s in sequence.values())

    def percentiles(samples: list[float]) -> list[float]:
        return [round(median(samples), 2), round(sorted(samples)[math.ceil(.95 * len(samples)) - 1], 2)]

    return dict(windows=windows, relay=relay, oneSlow=slow, frames=len(delivered_ms),
                producerBurstMs=round(burst_ms, 2), toReceiverMs=percentiles(queue_ms),
                sendReturnedMs=percentiles(delivered_ms))


async def main() -> None:
    await measure(1, False, False)
    for relay in (False, True):
        for windows in (1, 4):
            for slow in (False, True):
                print(json.dumps(await measure(windows, relay, slow)))


if __name__ == "__main__":
    asyncio.run(main())
