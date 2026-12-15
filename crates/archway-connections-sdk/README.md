# Archway Connections Rust SDK

A Rust 2024 client for canonical `archway.event.v1` capture. The collector applies its tracking plan and consent gate before delivering events.

```rust
use archway_connections_sdk::{Client, Config, ConsentScope, TrackEvent};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = Client::new(Config::new(
        "http://127.0.0.1:8787",
        std::env::var("CONNECTIONS_WRITE_KEY")?,
    ))?;
    let mut event = TrackEvent::new("checkout_started");
    event.common.idempotency_key = Some("checkout:7dd94f".into());
    event.common.consent = Some(ConsentScope::Analytics);
    let capture = client.track(event)?;
    let stats = client.shutdown()?;
    assert!(capture.is_queued());
    assert_eq!(stats.failed, 0);
    Ok(())
}
```

- `track`, `identify`, `group`, and `page` accept typed inputs. The common input carries event time, identity, traits, context, properties, and optional consent. An omitted consent scope uses collector/source defaults.
- Reuse an idempotency key only for the same logical event. The event ID is the lowercase SHA-256 digest of the exact UTF-8 key. When omitted, the SDK hashes a random nonce. Each queued event freezes its bytes, timestamp, and ID through retries.
- One worker per client batches to at most 100 events and 480 KiB per request. The default queue holds up to 1,000 events and 8 MiB of serialized events including the in-flight batch. The default flush interval is five seconds. `Duration::ZERO` flushes immediately. `DropNewest` reports a dropped capture and `Block` waits for capacity.
- `flush` waits for previously queued events. `shutdown` closes capture and drains the queue. Both return cumulative counters for acceptance, deduplication, rejection, drops, quarantine, and failure. Read the counters to detect delivery failures. The queue is in memory. After retry exhaustion callers that require durable delivery should replay from their own outbox using the original keys.
- Retryable responses are HTTP 408, 425, 429, and 5xx. Transient transport failures also retry. The worker uses bounded exponential jitter and honors HTTP-date or integer `Retry-After`. A server delay above the configured maximum ends the current delivery attempt without an early retry.
- `Client::new` uses HTTP/1.1 to a literal IPv4 or IPv6 loopback address with an explicit port. Use `Client::with_transport` with an HTTPS transport for remote collectors. A custom transport supplies the Bearer header, JSON POST, deadlines, bounded responses, and redirect refusal. Its error type carries neither response bodies nor credentials.

The checked-in lockfile pins the small Rust dependencies used for timestamps, entropy, SHA-256, JSON, and HTTP parsing. With the locked dependencies cached, run `cargo test --offline --locked`. From the repository root, run `node --test crates/archway-connections-sdk/tests/connections.test.ts` with Cargo in PATH and the test PostgreSQL instance available to exercise the real local Connections server.
