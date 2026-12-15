"""A bounded, standard-library client for the Connections batch endpoint."""
from collections import Counter
import hashlib
import http.client
import ipaddress
import math
import json
import random
import secrets
import socket
import threading
import time
import urllib.parse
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
        counts = (max_queue_size, max_batch_size, max_retries)
        durations = (timeout, flush_interval, retry_base, retry_max)
        if any(type(value) is not int for value in counts) or any(type(value) not in (int, float) or not math.isfinite(value) or value > threading.TIMEOUT_MAX for value in durations):
            raise ValueError('invalid client configuration')
        if not isinstance(write_key, str) or not write_key or not 1 <= max_batch_size <= 100 or max_queue_size < max_batch_size or timeout <= 0 or not 0 <= max_retries <= 10 or flush_interval < 0 or retry_base < 0 or retry_max < retry_base:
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
        self._url = url
        self._thread = None
        if flush_interval:
            self._thread = threading.Thread(target=self._worker, args=(flush_interval,), daemon=True)
            self._thread.start()

    def _worker(self, interval):
        while not self._stop.wait(interval):
            try:
                self._flush(background=True)
            except DeliveryError:
                pass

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

    def _request(self, body):
        connection_type = http.client.HTTPSConnection if self._url.scheme == 'https' else http.client.HTTPConnection
        connection = connection_type(self._url.hostname, self._url.port, timeout=self._timeout)
        expired = threading.Event()
        captured_socket = [None]

        def expire():
            expired.set()
            sock = captured_socket[0] or connection.sock
            if sock is not None:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

        deadline = time.monotonic() + self._timeout
        timer = threading.Timer(self._timeout, expire)
        timer.daemon = True
        timer.start()
        try:
            connection.connect()
            captured_socket[0] = connection.sock
            if expired.is_set() or time.monotonic() >= deadline:
                raise TimeoutError('request deadline exceeded')
            path = self._url.path.rstrip('/') + '/v1/batch'
            connection.request('POST', path, body=body, headers={
                'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self._key,
            })
            response = connection.getresponse()
            if not (200 <= response.status < 300) and response.status != 400:
                return response.status, response.getheader('Retry-After'), b''
            try:
                raw = response.read(1024 * 1024 + 1)
            except (OSError, http.client.HTTPException) as error:
                if response.status == 400:
                    raise ValueError('incomplete HTTP 400 response') from error
                raise
            if expired.is_set() or time.monotonic() >= deadline:
                if response.status == 400:
                    raise ValueError('incomplete HTTP 400 response')
                raise TimeoutError('request deadline exceeded')
            if len(raw) > 1024 * 1024:
                raise ValueError('response too large')
            declared = response.getheader('Content-Length')
            if declared is not None and (not declared.isdigit() or int(declared) != len(raw)):
                raise ValueError('incomplete response')
            return response.status, response.getheader('Retry-After'), raw
        finally:
            timer.cancel()
            timer.join()
            connection.close()

    def _send(self, events):
        body = b'{"events":[' + b','.join(events) + b']}'
        for attempt in range(self._retries + 1):
            retry_after = None
            try:
                status, retry_after, raw = self._request(body)
                if 200 <= status < 300 or status == 400:
                    parsed = json.loads(raw)
                    if not isinstance(parsed, dict):
                        raise ValueError('invalid batch response')
                    result = FlushResult()
                    if 'results' in parsed:
                        items = parsed['results']
                        if not isinstance(items, list) or len(items) != len(events) or any(not isinstance(item, dict) for item in items):
                            raise ValueError('incomplete batch response')
                        if any('event_id' in item for item in items):
                            expected = Counter(json.loads(event)['event_id'] for event in events)
                            received = [item.get('event_id') for item in items]
                            if any(not isinstance(value, str) for value in received) or Counter(received) != expected:
                                raise ValueError('receipt IDs mismatch')
                        statuses = [item.get('status') for item in items]
                        if any(value not in ('accepted', 'duplicate', 'rejected', 'dropped_contract', 'dropped_guardrail', 'quarantined_contract') for value in statuses):
                            raise ValueError('incomplete batch response')
                        if status == 400 and ('rejected' not in statuses or 'accepted' in statuses or 'duplicate' in statuses):
                            raise ValueError('invalid HTTP 400 receipt')
                        result = FlushResult(statuses.count('accepted'), statuses.count('duplicate'), sum(statuses.count(value) for value in ('rejected', 'dropped_contract', 'dropped_guardrail', 'quarantined_contract')))
                    elif 'accepted' in parsed and status != 400:
                        accepted, rejected = parsed['accepted'], parsed.get('rejected', 0)
                        if type(accepted) is not int or type(rejected) is not int or min(accepted, rejected) < 0 or accepted + rejected != len(events):
                            raise ValueError('incomplete batch response')
                        result = FlushResult(accepted, 0, rejected)
                    else:
                        raise ValueError('incomplete batch response')
                    if result.rejected:
                        raise DeliveryError('batch partially rejected', result)
                    return result
                if status not in (408, 425, 429) and status < 500:
                    raise DeliveryError('HTTP %d' % status, FlushResult(failed=len(events)))
                if attempt == self._retries:
                    raise DeliveryError('HTTP %d' % status, FlushResult(failed=len(events)))
            except DeliveryError:
                raise
            except Exception as error:
                if not isinstance(error, (OSError, http.client.HTTPException)) or attempt == self._retries:
                    raise DeliveryError('batch delivery failed', FlushResult(failed=len(events))) from None
                retry_after = None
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
                if background:
                    with self._lock:
                        self._background_failed = True
                        self._background_result.accepted += total.accepted
                        self._background_result.duplicated += total.duplicated
                        self._background_result.rejected += total.rejected
                        self._background_result.failed += total.failed
                raise DeliveryError('batch delivery failed', total)
            return total

    def shutdown(self):
        with self._lock:
            self._closed = True
        self._stop.set()
        if self._thread:
            self._thread.join()
        return self.flush()
