mod event;
mod money;
mod transport;
mod webhook;
pub use event::*;
pub use money::*;
pub use transport::{BatchRequest, BatchResponse, Transport, TransportError};
pub use webhook::*;

use event::FrozenEvent;
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::error::Error as StdError;
use std::fmt;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

const MAX_BATCH_EVENTS: usize = 100;
const MAX_BATCH_BYTES: usize = 480 * 1024;
const BATCH_WRAPPER_BYTES: usize = 13;
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub enum Backpressure {
    DropNewest,
    Block,
}

pub struct Config {
    host: String,
    write_key: String,
    pub environment: Environment,
    pub build: Option<String>,
    pub default_consent: Option<ConsentBlock>,
    pub dry_run: bool,
    pub disabled: bool,
    pub max_batch_size: usize,
    pub max_queue_size: usize,
    pub max_queue_bytes: usize,
    pub flush_interval: Duration,
    pub backpressure: Backpressure,
    pub max_retries: u32,
    pub retry_base: Duration,
    pub retry_max: Duration,
    pub timeout: Duration,
}

impl Config {
    pub fn new(host: impl Into<String>, write_key: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            write_key: write_key.into(),
            environment: Environment::default(),
            build: None,
            default_consent: None,
            dry_run: false,
            disabled: false,
            max_batch_size: 100,
            max_queue_size: 1000,
            max_queue_bytes: 8 * 1024 * 1024,
            flush_interval: Duration::from_secs(5),
            backpressure: Backpressure::DropNewest,
            max_retries: 3,
            retry_base: Duration::from_millis(250),
            retry_max: Duration::from_secs(30),
            timeout: Duration::from_secs(10),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    InvalidConfig,
    InvalidEvent,
    EntropyUnavailable,
    WorkerUnavailable,
    Closed,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidConfig => "invalid Connections configuration",
            Self::InvalidEvent => "invalid event payload",
            Self::EntropyUnavailable => "could not generate an event nonce",
            Self::WorkerUnavailable => "Connections batch worker unavailable",
            Self::Closed => "Connections client is closed",
        })
    }
}

impl StdError for Error {}

#[derive(Debug, PartialEq, Eq)]
pub enum Capture {
    Queued { event_id: String },
    Dropped { event_id: String },
}

impl Capture {
    pub fn is_queued(&self) -> bool {
        matches!(self, Self::Queued { .. })
    }

    pub fn event_id(&self) -> &str {
        match self {
            Self::Queued { event_id } | Self::Dropped { event_id } => event_id,
        }
    }
}

/// Cumulative delivery counters, including batches completed by the background worker.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DeliveryStats {
    pub accepted: usize,
    pub duplicated: usize,
    pub rejected: usize,
    pub dropped: usize,
    pub quarantined: usize,
    pub failed: usize,
    pub last_status: Option<u16>,
}

struct QueuedEvent {
    added: Instant,
    event: FrozenEvent,
}

#[derive(Default)]
struct Queue {
    pending: VecDeque<QueuedEvent>,
    bytes: usize,
    enqueued: usize,
    completed: usize,
    flush_through: usize,
    closing: bool,
    worker_stopped: bool,
    stats: DeliveryStats,
}

#[derive(Default)]
struct Shared {
    queue: Mutex<Queue>,
    changed: Condvar,
}

pub struct Client {
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
    backpressure: Backpressure,
    max_queue_size: usize,
    max_queue_bytes: usize,
    environment: Environment,
    build: Option<String>,
    default_consent: Option<ConsentBlock>,
    disabled: bool,
}

struct DryRunTransport;

impl Transport for DryRunTransport {
    fn send(&self, _request: BatchRequest<'_>) -> Result<BatchResponse, TransportError> {
        Ok(BatchResponse {
            status: 202,
            retry_after: None,
            body: Vec::new(),
        })
    }
}

impl Client {
    /// The built-in transport permits plaintext HTTP to a literal loopback address.
    pub fn new(config: Config) -> Result<Self, Error> {
        if config.dry_run || config.disabled {
            return Self::with_transport(config, DryRunTransport);
        }
        let transport = transport::LoopbackHttp::new(&config.host)?;
        Self::with_transport(config, transport)
    }

    /// Supply an HTTP transport for HTTPS or to integrate with an existing HTTP stack.
    pub fn with_transport(config: Config, transport: impl Transport) -> Result<Self, Error> {
        let raw_host_empty = config.host.is_empty();
        let host = config.host.trim_end_matches('/');
        let require_network = !config.dry_run && !config.disabled;
        let bad_host = !raw_host_empty
            && (!(host.starts_with("https://") || host.starts_with("http://"))
                || host
                    .bytes()
                    .any(|b| b <= b' ' || matches!(b, b'?' | b'#' | b'@' | b'\\')));
        if (require_network
            && (raw_host_empty
                || bad_host
                || config.write_key.is_empty()
                || !config.write_key.bytes().all(|b| b.is_ascii_graphic())))
            || bad_host
            || config
                .build
                .as_deref()
                .is_some_and(|b| b.encode_utf16().count() > 128)
            || config
                .default_consent
                .as_ref()
                .is_some_and(|c| c.validate().is_err())
            || !(1..=MAX_BATCH_EVENTS).contains(&config.max_batch_size)
            || config.max_queue_size == 0
            || config.max_queue_bytes == 0
            || config.timeout.is_zero()
            || config.max_retries > 10
            || config.retry_max > Duration::from_secs(300)
            || config.flush_interval > Duration::from_secs(3600)
            || config.timeout > Duration::from_secs(300)
        {
            return Err(Error::InvalidConfig);
        }
        let endpoint = if raw_host_empty {
            "https://dry-run.invalid/v1/batch".to_owned()
        } else {
            format!("{host}/v1/batch")
        };
        let mut client = Self {
            shared: Arc::default(),
            worker: None,
            backpressure: config.backpressure,
            max_queue_size: config.max_queue_size,
            max_queue_bytes: config.max_queue_bytes,
            environment: config.environment,
            build: config.build.clone(),
            default_consent: config.default_consent.clone(),
            disabled: config.disabled,
        };
        if !config.disabled {
            let shared = Arc::clone(&client.shared);
            client.worker = Some(
                thread::Builder::new()
                    .name("connections-delivery".into())
                    .spawn(move || {
                        let _stop_marker = WorkerStop(&shared);
                        drain(&shared, &config, &endpoint, &transport);
                    })
                    .map_err(|_| Error::WorkerUnavailable)?,
            );
        }
        Ok(client)
    }

    pub fn track(&self, event: TrackEvent) -> Result<Capture, Error> {
        self.capture(Event::Track(event))
    }
    pub fn identify(&self, event: IdentifyEvent) -> Result<Capture, Error> {
        self.capture(Event::Identify(event))
    }
    pub fn group(&self, event: GroupEvent) -> Result<Capture, Error> {
        self.capture(Event::Group(event))
    }
    pub fn page(&self, event: PageEvent) -> Result<Capture, Error> {
        self.capture(Event::Page(event))
    }
    pub fn screen(&self, event: ScreenEvent) -> Result<Capture, Error> {
        self.capture(Event::Screen(event))
    }
    pub fn alias(&self, event: AliasEvent) -> Result<Capture, Error> {
        self.capture(Event::Alias(event))
    }
    pub fn consent(&self, event: ConsentEvent) -> Result<Capture, Error> {
        self.capture(Event::Consent(event))
    }
    pub fn track_order(&self, event: OrderEvent) -> Result<Capture, Error> {
        self.capture(Event::Order(event))
    }

    pub fn capture(&self, event: Event) -> Result<Capture, Error> {
        let FrozenEvent { id, json } = event
            .freeze(
                self.environment,
                self.build.as_deref(),
                self.default_consent.as_ref(),
            )?
            .encode()?;
        if json.len() + BATCH_WRAPPER_BYTES > MAX_BATCH_BYTES || json.len() > self.max_queue_bytes {
            return Err(Error::InvalidEvent);
        }
        if self.disabled {
            let queue = self.shared.queue.lock().unwrap();
            if queue.closing {
                return Err(Error::Closed);
            }
            return Ok(Capture::Dropped { event_id: id });
        }
        let mut queue = self.shared.queue.lock().unwrap();
        loop {
            if queue.closing {
                return Err(Error::Closed);
            }
            if queue.worker_stopped {
                return Err(Error::WorkerUnavailable);
            }
            if queue.enqueued - queue.completed < self.max_queue_size
                && json.len() <= self.max_queue_bytes - queue.bytes
            {
                break;
            }
            if matches!(self.backpressure, Backpressure::DropNewest) {
                queue.stats.dropped += 1;
                return Ok(Capture::Dropped { event_id: id });
            }
            // Flush partial batches if queue limits would otherwise block the producer.
            queue.flush_through = queue.enqueued;
            self.shared.changed.notify_all();
            queue = self.shared.changed.wait(queue).unwrap();
        }
        queue.bytes += json.len();
        queue.enqueued += 1;
        queue.pending.push_back(QueuedEvent {
            added: Instant::now(),
            event: FrozenEvent {
                id: id.clone(),
                json,
            },
        });
        self.shared.changed.notify_all();
        Ok(Capture::Queued { event_id: id })
    }

    /// Wait for the events captured before this call and return cumulative delivery stats.
    pub fn flush(&self) -> Result<DeliveryStats, Error> {
        self.flush_inner(false)
    }

    /// Close capture, drain the remaining batch, and return cumulative delivery stats.
    pub fn shutdown(&self) -> Result<DeliveryStats, Error> {
        self.flush_inner(true)
    }

    fn flush_inner(&self, close: bool) -> Result<DeliveryStats, Error> {
        let mut queue = self.shared.queue.lock().unwrap();
        queue.closing |= close;
        let target = queue.enqueued;
        queue.flush_through = target;
        self.shared.changed.notify_all();
        while queue.completed < target {
            if queue.worker_stopped {
                return Err(Error::WorkerUnavailable);
            }
            queue = self.shared.changed.wait(queue).unwrap();
        }
        Ok(queue.stats)
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            let _ = self.shutdown();
            let _ = worker.join();
        }
    }
}

struct WorkerStop<'a>(&'a Shared);

impl Drop for WorkerStop<'_> {
    fn drop(&mut self) {
        let mut queue = self.0.queue.lock().unwrap_or_else(|e| e.into_inner());
        queue.worker_stopped = true;
        self.0.changed.notify_all();
    }
}

fn drain(shared: &Shared, config: &Config, endpoint: &str, transport: &impl Transport) {
    let mut queue = shared.queue.lock().unwrap();
    loop {
        let Some(first) = queue.pending.front() else {
            if queue.closing {
                return;
            }
            queue = shared.changed.wait(queue).unwrap();
            continue;
        };
        let delay = config.flush_interval.saturating_sub(first.added.elapsed());
        if queue.pending.len() < config.max_batch_size
            && queue.completed >= queue.flush_through
            && !queue.closing
            && !delay.is_zero()
        {
            queue = shared.changed.wait_timeout(queue, delay).unwrap().0;
            continue;
        }

        let mut body = b"{\"events\":[".to_vec();
        let mut byte_count = 0;
        let mut ids = Vec::new();
        while let Some(item) = queue.pending.front() {
            let separator = usize::from(!ids.is_empty());
            if ids.len() == config.max_batch_size
                || body.len() + separator + item.event.json.len() + 2 > MAX_BATCH_BYTES
            {
                break;
            }
            let event = queue.pending.pop_front().unwrap().event;
            if separator > 0 {
                body.push(b',');
            }
            body.extend_from_slice(&event.json);
            byte_count += event.json.len();
            ids.push(event.id);
        }
        body.extend_from_slice(b"]}");
        drop(queue);

        let result = deliver(transport, config, endpoint, &body, &ids);
        queue = shared.queue.lock().unwrap();
        queue.bytes -= byte_count;
        queue.completed += ids.len();
        queue.stats.accepted += result.accepted;
        queue.stats.duplicated += result.duplicated;
        queue.stats.rejected += result.rejected;
        queue.stats.dropped += result.dropped;
        queue.stats.quarantined += result.quarantined;
        queue.stats.failed += result.failed;
        queue.stats.last_status = result.last_status;
        shared.changed.notify_all();
    }
}

fn deliver(
    transport: &impl Transport,
    config: &Config,
    endpoint: &str,
    body: &[u8],
    ids: &[String],
) -> DeliveryStats {
    let count = ids.len();
    if config.dry_run {
        return DeliveryStats {
            accepted: count,
            last_status: Some(202),
            ..DeliveryStats::default()
        };
    }
    for attempt in 0..=config.max_retries {
        let reply = transport.send(BatchRequest {
            endpoint,
            write_key: &config.write_key,
            body,
            timeout: config.timeout,
        });
        let (status, retryable, retry_after) = match reply {
            Ok(response) if (200..300).contains(&response.status) || response.status == 400 => {
                let parsed = summarize(&response, ids);
                if let Some(stats) = parsed {
                    return stats;
                }
                (Some(response.status), false, None)
            }
            Ok(response) => (
                Some(response.status),
                matches!(response.status, 408 | 425 | 429 | 500..=599),
                response.retry_after,
            ),
            Err(error) => (None, error == TransportError::Transient, None),
        };
        if !retryable || attempt == config.max_retries {
            return DeliveryStats {
                failed: count,
                last_status: status,
                ..DeliveryStats::default()
            };
        }
        let ceiling = config.retry_max;
        let indicated = retry_after.as_deref().and_then(|value| {
            let value = value.trim();
            if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
                return Some(Duration::from_secs(value.parse().unwrap_or(u64::MAX)));
            }
            httpdate::parse_http_date(value)
                .ok()
                .map(|date| date.duration_since(SystemTime::now()).unwrap_or_default())
        });
        let delay = if let Some(limit) = indicated {
            if limit > ceiling {
                return DeliveryStats {
                    failed: count,
                    last_status: status,
                    ..DeliveryStats::default()
                };
            }
            limit
        } else {
            let cap = config.retry_base.saturating_mul(1 << attempt).min(ceiling);
            let mut entropy = [0; 4];
            let fraction = if getrandom::fill(&mut entropy).is_ok() {
                f64::from(u32::from_ne_bytes(entropy)) / f64::from(u32::MAX)
            } else {
                0.5
            };
            cap.mul_f64(fraction)
        };
        thread::sleep(delay);
    }
    unreachable!()
}

#[derive(Deserialize)]
struct Results {
    results: Vec<ItemResult>,
}

#[derive(Deserialize)]
struct ItemResult {
    status: String,
    #[serde(default, deserialize_with = "present_receipt_id")]
    event_id: Option<String>,
}

fn present_receipt_id<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

fn summarize(response: &BatchResponse, ids: &[String]) -> Option<DeliveryStats> {
    if response.body.len() > MAX_RESPONSE_BYTES {
        return None;
    }
    let results: Results = serde_json::from_slice(&response.body).ok()?;
    if results.results.len() != ids.len() {
        return None;
    }
    let has_ids = results
        .results
        .iter()
        .any(|result| result.event_id.is_some());
    let mut unclaimed = HashMap::new();
    if has_ids {
        for id in ids {
            *unclaimed.entry(id.as_str()).or_insert(0_usize) += 1;
        }
    }
    let mut stats = DeliveryStats {
        last_status: Some(response.status),
        ..DeliveryStats::default()
    };
    for result in results.results {
        if has_ids {
            let available = unclaimed.get_mut(result.event_id.as_deref()?)?;
            *available = available.checked_sub(1)?;
        }
        match result.status.as_str() {
            "accepted" => stats.accepted += 1,
            "duplicate" => stats.duplicated += 1,
            "rejected" => stats.rejected += 1,
            "dropped" | "dropped_contract" | "dropped_guardrail" => stats.dropped += 1,
            "quarantined_contract" => stats.quarantined += 1,
            _ => stats.failed += 1,
        }
    }
    if response.status == 400
        && (stats.accepted > 0 || stats.duplicated > 0 || stats.rejected == 0 || stats.failed > 0)
    {
        return None;
    }
    Some(stats)
}
