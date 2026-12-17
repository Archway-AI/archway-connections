# Python SDK

Python 3.11 or later; zero external runtime dependencies. Install with `pip install archway-connections` (once published) or from `sdks/python`.

```python
from archway_connections import ArchwayClient
client = ArchwayClient("https://collector.example.com", "write-key")
client.track("order_completed", idempotency_key="unique-order-event", consent={"scope": "analytics"})
client.shutdown()
```

An idempotency key must uniquely identify one logical event. Its UTF-8 SHA-256 is the event ID; omitted keys use a random nonce. Events are serialized when queued. The in-memory queue drops nothing silently: a full queue raises `BufferError`. Delivery retries are bounded. `flush` and `shutdown` raise `DeliveryError` on terminal failures or rejected events and expose counts through `result`; failed batches are removed, so callers should persist their own source events for recovery. Background failures are surfaced by a subsequent flush or shutdown. Queue contents do not survive process exit. Shutdown can take the configured timeout and retry delays per batch. No automatic redirect is followed. The caller is responsible for valid canonical event properties and consent.

HTTPS is required except for loopback HTTP. A response must contain complete per-event results or complete accepted/rejected counts; malformed and incomplete responses are reported as failures. A `Retry-After` beyond the configured maximum fails the batch instead of retrying early. A flush processes the queue snapshot present when it begins. `identify` accepts `traits` as a mapping.

Each HTTP attempt has an absolute deadline enforced by closing its socket, including slow response headers and bodies. System DNS resolution is synchronous in the Python standard library and may exceed that deadline if the resolver itself stalls; shutdown waits for an in-progress resolver call to return. Delivery failures remain visible to the next foreground flush even when the background worker is active.
