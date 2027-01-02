"""A bounded, standard-library client for the Connections batch endpoint."""
from collections import Counter
from decimal import Decimal
import hashlib
import hmac
import http.client
import ipaddress
import math
import json
import random
import re
import secrets
import socket
import threading
import time
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from types import TracebackType
from typing import Any, Literal, Mapping, Self, Sequence, TypedDict, Unpack

LIBRARY_NAME = 'archway-connections-python'
LIBRARY_VERSION = '0.1.0'

_ZERO_DECIMAL = frozenset({
    'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG',
    'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
})
_THREE_DECIMAL = frozenset({'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'})
_MAX_SAFE_INT = 9_007_199_254_740_991
_DECIMAL_RE = re.compile(r'^(-?)(\d+)(?:\.(\d+))?\Z', re.ASCII)
_EVENT_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}\Z', re.ASCII)
_HEX64_RE = re.compile(r'^[0-9a-fA-F]{64}\Z', re.ASCII)
_VALID_ENVIRONMENTS = frozenset({'test', 'preview', 'production'})
_VALID_CONSENT_SCOPES = frozenset({'unknown', 'denied', 'analytics', 'marketing'})
_VALID_PURPOSE_STATES = frozenset({'granted', 'denied', 'unknown'})
_CONSENT_PURPOSE_KEYS = frozenset({'analytics_storage', 'ad_storage', 'ad_user_data', 'ad_personalization'})
_CONSENT_KEYS = frozenset({'scope', 'policy_revision', 'region', 'gpc'}) | _CONSENT_PURPOSE_KEYS


def _utf16_len(value: str) -> int:
    return len(value.encode('utf-16-le')) // 2


def _validate_consent(mapping: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(mapping, Mapping):
        raise ValueError('consent must be a mapping')
    out: dict[str, Any] = {}
    for key, val in mapping.items():
        if key not in _CONSENT_KEYS:
            raise ValueError(f'unknown consent field: {key}')
        if val is None:
            continue
        if key == 'scope':
            if not isinstance(val, str) or val not in _VALID_CONSENT_SCOPES:
                raise ValueError('invalid consent scope')
            out['scope'] = val
        elif key == 'policy_revision':
            if not isinstance(val, str) or _utf16_len(val) > 128:
                raise ValueError('invalid consent policy_revision')
            out['policy_revision'] = val
        elif key == 'region':
            if not isinstance(val, str) or _utf16_len(val) > 16:
                raise ValueError('invalid consent region')
            out['region'] = val
        elif key == 'gpc':
            if type(val) is not bool:
                raise ValueError('invalid consent gpc')
            out['gpc'] = val
        elif key in _CONSENT_PURPOSE_KEYS:
            if not isinstance(val, str) or val not in _VALID_PURPOSE_STATES:
                raise ValueError(f'invalid {key}')
            out[key] = val
    return out


def currency_exponent(currency: str) -> int:
    upper = currency.strip().upper()
    if upper in _ZERO_DECIMAL:
        return 0
    if upper in _THREE_DECIMAL:
        return 3
    return 2


def to_minor(amount: str | int | Decimal | None, currency: str) -> int | None:
    if amount is None or isinstance(amount, bool):
        return None
    exp = currency_exponent(currency)
    if isinstance(amount, int):
        if abs(amount) > _MAX_SAFE_INT:
            return None
        minor = amount * (10 ** exp)
        return None if abs(minor) > _MAX_SAFE_INT else minor
    if isinstance(amount, Decimal):
        if not amount.is_finite():
            return None
        if amount.is_zero():
            return 0
        adj = amount.adjusted()
        if adj > 16:
            return None
        if adj < -(exp + 1):
            return 0
        text = format(amount, 'f')
    elif isinstance(amount, str):
        text = amount.strip()
    else:
        return None
    match = _DECIMAL_RE.match(text)
    if not match:
        return None
    sign, whole, frac = match.group(1), match.group(2), match.group(3) or ''
    trimmed_whole = whole.lstrip('0') or '0'
    if trimmed_whole != '0' and len(trimmed_whole) + exp > 17:
        return None
    fraction = (frac + '0' * exp)[:exp]
    round_up = 1 if len(frac) > exp and ord(frac[exp]) >= ord('5') else 0
    minor = int(trimmed_whole + fraction) + round_up
    if minor > _MAX_SAFE_INT:
        return None
    if minor == 0:
        return 0
    return -minor if sign == '-' else minor


def to_major(minor: int, currency: str) -> str:
    exp = currency_exponent(currency)
    if exp == 0:
        return str(minor)
    sign = '-' if minor < 0 else ''
    scale = 10 ** exp
    whole, frac = divmod(abs(minor), scale)
    return f'{sign}{whole}.{frac:0{exp}d}'


@dataclass(frozen=True)
class WebhookVerifyResult:
    ok: bool
    timestamp_sec: int | None = None
    reason: str | None = None


def sign_webhook_body(raw_body: str, secret: str, timestamp_sec: int) -> str:
    mac = hmac.new(secret.encode('utf-8'), f'{timestamp_sec}.{raw_body}'.encode('utf-8'), hashlib.sha256).hexdigest()
    return f't={timestamp_sec},v1={mac}'


def verify_webhook_signature(
    raw_body: str,
    signature_header: str | None,
    secret: str,
    *,
    now_sec: int | None = None,
    tolerance_sec: int = 300,
) -> WebhookVerifyResult:
    if not signature_header:
        return WebhookVerifyResult(ok=False, reason='missing signature header')
    if not secret:
        return WebhookVerifyResult(ok=False, reason='missing signing secret')
    if type(tolerance_sec) is not int or tolerance_sec < 0:
        return WebhookVerifyResult(ok=False, reason='invalid tolerance')
    timestamp_sec: int | None = None
    sigs: list[str] = []
    for part in signature_header.split(','):
        if '=' not in part:
            continue
        key, val = part.split('=', 1)
        key, val = key.strip(), val.strip()
        if key == 't':
            if val and val.isascii() and val.isdigit():
                trimmed = val.lstrip('0') or '0'
                if len(trimmed) <= 16:
                    parsed = int(trimmed)
                    timestamp_sec = parsed if parsed <= _MAX_SAFE_INT else None
                else:
                    timestamp_sec = None
            else:
                timestamp_sec = None
        elif key == 'v1' and _HEX64_RE.match(val):
            sigs.append(val.lower())
    if timestamp_sec is None:
        return WebhookVerifyResult(ok=False, reason='missing or invalid timestamp')
    if not sigs:
        return WebhookVerifyResult(ok=False, reason='missing v1 signature')
    current = int(time.time()) if now_sec is None else now_sec
    if abs(current - timestamp_sec) > tolerance_sec:
        return WebhookVerifyResult(ok=False, reason='signature timestamp outside tolerance window')
    expected = hmac.new(secret.encode('utf-8'), f'{timestamp_sec}.{raw_body}'.encode('utf-8'), hashlib.sha256).hexdigest()
    matched = False
    for candidate in sigs:
        if hmac.compare_digest(candidate, expected):
            matched = True
    if matched:
        return WebhookVerifyResult(ok=True, timestamp_sec=timestamp_sec)
    return WebhookVerifyResult(ok=False, reason='signature mismatch')


class EventOptions(TypedDict, total=False):
    event_id: str
    idempotency_key: str
    occurred_at: str | datetime
    properties: Mapping[str, Any]
    traits: Mapping[str, Any]
    context: Mapping[str, Any]
    user_id: str
    anonymous_id: str
    session_id: str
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
                 retry_base: float = .25, retry_max: float = 10,
                 environment: str = 'production', build: str | None = None,
                 default_consent: Mapping[str, Any] | None = None,
                 dry_run: bool = False, disabled: bool = False):
        require_network = not dry_run and not disabled
        effective_host = host or ('https://dry-run.invalid' if not require_network else '')
        url = urllib.parse.urlsplit(effective_host)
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
        if environment not in _VALID_ENVIRONMENTS:
            raise ValueError('invalid environment')
        if build is not None and (not isinstance(build, str) or _utf16_len(build) > 128):
            raise ValueError('invalid build')
        validated_default_consent = _validate_consent(default_consent) if default_consent is not None else None
        if require_network and (not isinstance(write_key, str) or not write_key):
            raise ValueError('invalid client configuration')
        if not isinstance(write_key, str) or not 1 <= max_batch_size <= 100 or max_queue_size < max_batch_size or timeout <= 0 or not 0 <= max_retries <= 10 or flush_interval < 0 or retry_base < 0 or retry_max < retry_base:
            raise ValueError('invalid client configuration')
        self.endpoint = effective_host.rstrip('/') + '/v1/batch'
        self._key = write_key
        self._environment = environment
        self._build = build
        self._default_consent = validated_default_consent
        self._dry_run = dry_run
        self._disabled = disabled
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
        if flush_interval and not disabled:
            self._thread = threading.Thread(target=self._worker, args=(flush_interval,), daemon=True)
            self._thread.start()

    def _worker(self, interval):
        while not self._stop.wait(interval):
            try:
                self._flush(background=True)
            except DeliveryError:
                pass

    def _enqueue(self, kind: str, name: str, *, event_id: str | None = None,
                 idempotency_key: str | None = None, occurred_at: str | datetime | None = None,
                 properties: Mapping[str, Any] | None = None, user_id: str | None = None,
                 anonymous_id: str | None = None, session_id: str | None = None,
                 consent: Mapping[str, Any] | None = None,
                 traits: Mapping[str, Any] | None = None,
                 context: Mapping[str, Any] | None = None):
        if not name or idempotency_key == '':
            raise ValueError('event name and supplied idempotency key must be nonempty')
        if event_id is not None:
            if not isinstance(event_id, str) or not _EVENT_ID_RE.match(event_id):
                raise ValueError('invalid event_id')
            resolved_id = event_id
        else:
            key = idempotency_key if idempotency_key is not None else secrets.token_hex(32)
            resolved_id = hashlib.sha256(key.encode('utf-8')).hexdigest()
        if isinstance(occurred_at, datetime):
            ts = occurred_at.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
        elif isinstance(occurred_at, str) and occurred_at.strip():
            ts = occurred_at.strip()
        else:
            ts = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
        merged_context: dict[str, Any] = dict(context or {})
        if merged_context.get('library') is None:
            merged_context['library'] = {'name': LIBRARY_NAME, 'version': LIBRARY_VERSION}
        event: dict[str, Any] = {
            'protocol_version': 'archway.event.v1',
            'event_id': resolved_id,
            'type': kind,
            'event_name': name,
            'source': 'server',
            'environment': self._environment,
            'occurred_at': ts,
            'context': merged_context,
            'properties': dict(properties or {}),
        }
        if self._build is not None:
            event['build'] = self._build
        identity = {}
        if user_id is not None:
            identity['user_id'] = user_id
        if anonymous_id is not None:
            identity['instance_id'] = anonymous_id
        if session_id is not None:
            identity['session_id'] = session_id
        if identity:
            event['identity'] = identity
        effective_consent = _validate_consent(consent) if consent is not None else (dict(self._default_consent) if self._default_consent is not None else None)
        if effective_consent is not None:
            event['consent'] = effective_consent
        if traits is not None:
            event['traits'] = dict(traits)
        data = json.dumps(event, separators=(',', ':'), allow_nan=False).encode()
        if len(data) + 14 > 480 * 1024:
            raise ValueError('event exceeds batch size limit')
        with self._lock:
            if self._closed:
                raise RuntimeError('client is closed')
            if self._disabled:
                return resolved_id
            if len(self._queue) >= self._max_queue:
                raise BufferError('queue is full')
            self._queue.append(data)
        return resolved_id

    def track(self, name: str, **kwargs: Unpack[EventOptions]) -> str:
        return self._enqueue('track', name, **kwargs)

    def identify(self, **kwargs: Unpack[EventOptions]) -> str:
        return self._enqueue('identify', 'identify', **kwargs)

    def page(self, name: str | None = None, category: str | None = None, **kwargs: Unpack[EventOptions]) -> str:
        properties = dict(kwargs.pop('properties', None) or {})
        if name is not None:
            properties['name'] = name
        if category is not None:
            properties['category'] = category
        return self._enqueue('page', 'page_view', properties=properties, **kwargs)

    def screen(self, name: str | None = None, category: str | None = None, **kwargs: Unpack[EventOptions]) -> str:
        properties = dict(kwargs.pop('properties', None) or {})
        if name is not None:
            properties['name'] = name
        if category is not None:
            properties['category'] = category
        return self._enqueue('screen', 'screen_view', properties=properties, **kwargs)

    def group(self, group_id: str, **kwargs: Unpack[EventOptions]) -> str:
        if not group_id:
            raise ValueError('group_id is required')
        properties = dict(kwargs.pop('properties', None) or {})
        properties['group_id'] = group_id
        return self._enqueue('group', 'group', properties=properties, **kwargs)

    def alias(self, previous_id: str, **kwargs: Unpack[EventOptions]) -> str:
        if not previous_id or not previous_id.strip():
            raise ValueError('previous_id is required')
        properties = dict(kwargs.pop('properties', None) or {})
        properties['previous_id'] = previous_id.strip()
        return self._enqueue('alias', 'alias', properties=properties, **kwargs)

    def consent(
        self,
        scope: str,
        *,
        policy_revision: str | None = None,
        analytics_storage: str | None = None,
        ad_storage: str | None = None,
        ad_user_data: str | None = None,
        ad_personalization: str | None = None,
        gpc: bool | None = None,
        region: str | None = None,
        **kwargs: Unpack[EventOptions],
    ) -> str:
        if scope not in _VALID_CONSENT_SCOPES:
            raise ValueError('invalid consent scope')
        block: dict[str, Any] = {'scope': scope}
        if policy_revision is not None:
            block['policy_revision'] = policy_revision
        for key, state in (
            ('analytics_storage', analytics_storage),
            ('ad_storage', ad_storage),
            ('ad_user_data', ad_user_data),
            ('ad_personalization', ad_personalization),
        ):
            if state is not None:
                if state not in _VALID_PURPOSE_STATES:
                    raise ValueError(f'invalid {key}')
                block[key] = state
        if gpc is not None:
            block['gpc'] = gpc
        if region is not None:
            block['region'] = region
        kwargs.pop('consent', None)
        return self._enqueue('consent', 'consent_updated', consent=block, **kwargs)

    def track_order(
        self,
        order_id: str,
        currency: str,
        *,
        value_minor: int | None = None,
        total: str | int | Decimal | None = None,
        items: Sequence[Mapping[str, Any]] | None = None,
        coupon: str | None = None,
        shipping_minor: int | None = None,
        tax_minor: int | None = None,
        **kwargs: Unpack[EventOptions],
    ) -> str:
        clean_order_id = order_id.strip() if isinstance(order_id, str) else ''
        if not clean_order_id or _utf16_len(clean_order_id) > 128:
            raise ValueError('order_id is required')
        clean_currency = currency.strip().upper() if isinstance(currency, str) else ''
        if len(clean_currency) != 3 or not clean_currency.isascii() or not clean_currency.isalpha():
            raise ValueError('currency must be a 3-letter ISO code')
        if value_minor is not None:
            if type(value_minor) is not int or value_minor < 0 or value_minor > _MAX_SAFE_INT:
                raise ValueError('value_minor must be a non-negative integer')
            minor = value_minor
        elif total is not None:
            parsed = to_minor(total, clean_currency)
            if parsed is None or parsed < 0:
                raise ValueError('total must be a valid non-negative decimal')
            minor = parsed
        else:
            raise ValueError('track_order requires value_minor or total')
        properties = dict(kwargs.pop('properties', None) or {})
        properties['order_id'] = clean_order_id
        properties['currency'] = clean_currency
        properties['value_minor'] = minor
        if items is not None:
            properties['items'] = [dict(item) for item in items]
        if coupon is not None:
            properties['coupon'] = coupon
        if shipping_minor is not None:
            if type(shipping_minor) is not int or shipping_minor < 0 or shipping_minor > _MAX_SAFE_INT:
                raise ValueError('shipping_minor must be a non-negative integer')
            properties['shipping_minor'] = shipping_minor
        if tax_minor is not None:
            if type(tax_minor) is not int or tax_minor < 0 or tax_minor > _MAX_SAFE_INT:
                raise ValueError('tax_minor must be a non-negative integer')
            properties['tax_minor'] = tax_minor
        if kwargs.get('event_id') is None and kwargs.get('idempotency_key') is None:
            kwargs['event_id'] = f'purchase_{clean_order_id}'
        return self._enqueue('track', 'purchase', properties=properties, **kwargs)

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
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + self._key,
                'User-Agent': f'{LIBRARY_NAME}/{LIBRARY_VERSION}',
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
        if self._dry_run:
            return FlushResult(accepted=len(events))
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

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> Literal[False]:
        if exc_type is None:
            self.shutdown()
            return False
        try:
            self.shutdown()
        except BaseException as shutdown_exc:
            if exc_val is not None:
                try:
                    detail = repr(shutdown_exc)
                except BaseException:
                    detail = '<unprintable cleanup exception>'
                try:
                    exc_val.add_note(f'ArchwayClient.shutdown() failed during exception exit: {detail}')
                except BaseException:
                    pass
        return False
