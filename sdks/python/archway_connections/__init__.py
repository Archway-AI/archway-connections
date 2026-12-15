"""A bounded, standard-library client for the Connections batch endpoint."""
import hashlib
import http.client
import ipaddress
import math
import json
import random
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Mapping, TypedDict, Unpack


class EventOptions(TypedDict, total=False):
    idempotency_key: str
    properties: Mapping[str, Any]
    traits: Mapping[str, Any]
    user_id: str
    anonymous_id: str
    consent: Mapping[str, Any]


@dataclass
class FlushResult:
    accepted: int = 0
    duplicated: int = 0
    rejected: int = 0
    failed: int = 0


class DeliveryError(Exception):
    """Delivery failed. The failed batch is not automatically requeued."""
    def __init__(self, message: str, result: FlushResult):
        super().__init__(message)
        self.result = result


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ArchwayClient:
    def __init__(self, host: str, write_key: str, *, max_queue_size: int = 1000,
                 max_batch_size: int = 20, flush_interval: float = 5,
                 timeout: float = 10, max_retries: int = 3,
                 retry_base: float = .25, retry_max: float = 10):
        url = urllib.parse.urlsplit(host)
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError('host must be an http(s) URL without credentials, query or fragment')
        if url.scheme == 'http':
            try:
                loopback = ipaddress.ip_address(url.hostname).is_loopback
            except ValueError:
                loopback = url.hostname == 'localhost'
            if not loopback:
                raise ValueError('plaintext HTTP requires a loopback host')
        if not write_key or not 1 <= max_batch_size <= 100 or max_queue_size < max_batch_size or timeout <= 0 or not 0 <= max_retries <= 10 or flush_interval < 0 or retry_base < 0 or retry_max < retry_base:
            raise ValueError('invalid client configuration')
        self.endpoint = host.rstrip('/') + '/v1/batch'
        self._key = write_key
        self._max_queue = max_queue_size
        self._batch = max_batch_size
        self._timeout, self._retries = timeout, max_retries
        self._base, self._max_delay = retry_base, retry_max
        self._queue: list[bytes] = []
        self._lock = threading.Lock()
        self._drain = threading.Lock()
        self._stop = threading.Event()
        self._closed = False
        self._background_result = FlushResult()
        self._background_failed = False
        self._opener = urllib.request.build_opener(_NoRedirect())
        self._thread = None
        if flush_interval:
            self._thread = threading.Thread(target=self._worker, args=(flush_interval,), daemon=True)
            self._thread.start()

    def _worker(self, interval):
        while not self._stop.wait(interval):
            try:
                self._flush(background=True)
            except DeliveryError as error:
                with self._lock:
                    self._background_failed = True
                    self._background_result.accepted += error.result.accepted
                    self._background_result.duplicated += error.result.duplicated
                    self._background_result.rejected += error.result.rejected
                    self._background_result.failed += error.result.failed

    def _enqueue(self, kind: str, name: str, *, idempotency_key: str | None = None,
                 properties: Mapping[str, Any] | None = None, user_id: str | None = None,
                 anonymous_id: str | None = None, consent: Mapping[str, Any] | None = None,
                 traits: Mapping[str, Any] | None = None):
        if not name or idempotency_key == '':
            raise ValueError('event name and supplied idempotency key must be nonempty')
        key = idempotency_key if idempotency_key is not None else secrets.token_hex(32)
        event_id = hashlib.sha256(key.encode('utf-8')).hexdigest()
        event = {'protocol_version': 'archway.event.v1', 'event_id': event_id,
                 'type': kind, 'event_name': name, 'source': 'server',
                 'occurred_at': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                 'properties': dict(properties or {})}
        identity = {}
        if user_id is not None:
            identity['user_id'] = user_id
        if anonymous_id is not None:
            identity['instance_id'] = anonymous_id
        if identity:
            event['identity'] = identity
        if consent is not None:
            event['consent'] = dict(consent)
        if traits is not None:
            event['traits'] = dict(traits)
        data = json.dumps(event, separators=(',', ':'), allow_nan=False).encode()
        if len(data) + 14 > 480 * 1024:
            raise ValueError('event exceeds batch size limit')
        with self._lock:
            if self._closed:
                raise RuntimeError('client is closed')
            if len(self._queue) >= self._max_queue:
                raise BufferError('queue is full')
            self._queue.append(data)
        return event_id

    def track(self, name: str, **kwargs: Unpack[EventOptions]) -> str:
        return self._enqueue('track', name, **kwargs)

    def identify(self, **kwargs: Unpack[EventOptions]) -> str:
        return self._enqueue('identify', 'identify', **kwargs)

    def page(self, **kwargs: Unpack[EventOptions]) -> str:
        return self._enqueue('page', 'page_view', **kwargs)

    def group(self, group_id: str, **kwargs: Unpack[EventOptions]) -> str:
        if not group_id:
            raise ValueError('group_id is required')
        properties = dict(kwargs.pop('properties', None) or {})
        properties['group_id'] = group_id
        return self._enqueue('group', 'group', properties=properties, **kwargs)

    def _send(self, events):
        body = b'{"events":[' + b','.join(events) + b']}'
        for attempt in range(self._retries + 1):
            request = urllib.request.Request(self.endpoint, data=body, headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self._key}, method='POST')
            try:
                with self._opener.open(request, timeout=self._timeout) as response:
                    raw = response.read(1024 * 1024 + 1)
                    if len(raw) > 1024 * 1024:
                        raise ValueError('response too large')
                    declared = response.headers.get('Content-Length')
                    if declared is not None and (not declared.isdigit() or int(declared) != len(raw)):
                        raise ValueError('incomplete response')
                    parsed = json.loads(raw)
                    result = FlushResult()
                    if isinstance(parsed, dict) and isinstance(parsed.get('results'), list):
                        statuses = [r.get('status') if isinstance(r, dict) else None for r in parsed['results']]
                        if len(statuses) != len(events) or any(s not in ('accepted', 'duplicate', 'rejected', 'dropped_contract', 'dropped_guardrail', 'quarantined_contract') for s in statuses):
                            raise ValueError('incomplete batch response')
                        result = FlushResult(statuses.count('accepted'), statuses.count('duplicate'), sum(statuses.count(s) for s in ('rejected', 'dropped_contract', 'dropped_guardrail', 'quarantined_contract')))
                    elif isinstance(parsed, dict) and 'accepted' in parsed:
                        a, r = parsed['accepted'], parsed.get('rejected', 0)
                        if type(a) is not int or type(r) is not int or min(a, r) < 0 or a + r != len(events):
                            raise ValueError('incomplete batch response')
                        result = FlushResult(a, 0, r)
                    else:
                        raise ValueError('incomplete batch response')
                    if result.rejected:
                        raise DeliveryError('batch partially rejected', result)
                    return result
            except urllib.error.HTTPError as error:
                status = error.code
                retry_after = error.headers.get('Retry-After')
                error.close()
                if not (status in (408, 425, 429) or status >= 500) or attempt == self._retries:
                    raise DeliveryError('HTTP %d' % status, FlushResult(failed=len(events))) from None
            except (OSError, ValueError, http.client.HTTPException) as error:
                retry_after = None
                if isinstance(error, ValueError) or attempt == self._retries:
                    raise DeliveryError('batch delivery failed', FlushResult(failed=len(events))) from None
            delay = min(self._max_delay, self._base * (2 ** attempt)) * random.uniform(.5, 1)
            if retry_after:
                try:
                    requested = float(retry_after)
                    if not math.isfinite(requested) or requested < 0:
                        raise ValueError('invalid retry delay')
                except ValueError:
                    try:
                        requested = max(0, (parsedate_to_datetime(retry_after) - datetime.now(timezone.utc)).total_seconds())
                    except (ValueError, TypeError, OverflowError):
                        requested = None
                if requested is not None:
                    if requested > self._max_delay:
                        raise DeliveryError('retry delay exceeds budget', FlushResult(failed=len(events)))
                    delay = requested
            time.sleep(delay)

    def flush(self):
        return self._flush(background=False)

    def _flush(self, background):
        total = FlushResult()
        failed = False
        with self._drain:
            with self._lock:
                remaining = len(self._queue)
                if not background and self._background_failed:
                    total = self._background_result
                    self._background_result = FlushResult()
                    self._background_failed = False
                    failed = True
            while remaining:
                with self._lock:
                    size, n = 13, 0
                    for event in self._queue[:min(self._batch, remaining)]:
                        if size + len(event) + 1 > 480 * 1024:
                            break
                        size += len(event) + 1
                        n += 1
                    events, self._queue = self._queue[:n], self._queue[n:]
                    remaining -= n
                try:
                    result = self._send(events)
                except DeliveryError as error:
                    result = error.result
                    failed = True
                total.accepted += result.accepted
                total.duplicated += result.duplicated
                total.rejected += result.rejected
                total.failed += result.failed
            if failed:
                raise DeliveryError('batch delivery failed', total)
            return total

    def shutdown(self):
        with self._lock:
            self._closed = True
        self._stop.set()
        if self._thread:
            self._thread.join()
        return self.flush()
