import os
import sys
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import hashlib
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from archway_connections import ArchwayClient

class Receiver(BaseHTTPRequestHandler):
    bodies = []
    def do_POST(self):
        self.__class__.bodies.append((self.path, self.headers.get('Authorization'), self.rfile.read(int(self.headers['Content-Length']))))
        self.send_response(202)
        self.end_headers()
        self.wfile.write(b'{"results":[{"status":"accepted"}]}')
    def log_message(self, *args):
        pass

class ClientTest(unittest.TestCase):
    def test_loopback_envelope(self):
        Receiver.bodies = []
        server = ThreadingHTTPServer(('127.0.0.1', 0), Receiver)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0)
            client.track('purchase', idempotency_key='unique', consent={'scope': 'analytics'})
            result = client.flush()
            self.assertEqual(result.accepted, 1)
            path, auth, body = Receiver.bodies[0]
            self.assertEqual((path, auth), ('/v1/batch', 'Bearer key'))
            event = json.loads(body)['events'][0]
            self.assertEqual(event['event_id'], hashlib.sha256(b'unique').hexdigest())
            self.assertEqual(event['consent']['scope'], 'analytics')
            client.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

class DeliveryTests(unittest.TestCase):
    def test_retry_freezes_bytes_and_partial_result(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            bodies = []
            def do_POST(self):
                self.__class__.bodies.append(self.rfile.read(int(self.headers['Content-Length'])))
                if len(self.bodies) == 1:
                    self.send_response(429)
                    self.send_header('Retry-After', '0')
                    self.end_headers()
                else:
                    self.send_response(202)
                    self.end_headers()
                    self.wfile.write(b'{"results":[{"status":"accepted"},{"status":"dropped_guardrail"}]}')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, max_retries=1)
            props = {'nested': {'value': 1}}
            c.track('one', properties=props)
            props['nested']['value'] = 2
            c.track('two')
            with self.assertRaises(DeliveryError) as failure: c.flush()
            self.assertEqual((failure.exception.result.accepted, failure.exception.result.rejected), (1, 1))
            self.assertEqual(Handler.bodies[0], Handler.bodies[1])
            self.assertEqual(json.loads(Handler.bodies[0])['events'][0]['properties']['nested']['value'], 1)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_queue_closed_and_unique_defaults(self):
        c = ArchwayClient('http://127.0.0.1:1', 'key', max_queue_size=2, max_batch_size=2, flush_interval=0, max_retries=0, timeout=.1)
        self.assertNotEqual(c.track('same'), c.track('same'))
        with self.assertRaises(BufferError): c.track('overflow')
        from archway_connections import DeliveryError
        with self.assertRaises(DeliveryError) as failure: c.shutdown()
        self.assertEqual(failure.exception.result.failed, 2)
        with self.assertRaises(RuntimeError): c.track('closed')

    def test_redirect_refused_without_credential_forwarding(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            redirected = False
            def do_POST(self):
                if self.path == '/other': self.__class__.redirected = True
                self.send_response(307)
                self.send_header('Location', '/other')
                self.end_headers()
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'secret', flush_interval=0, max_retries=1)
            c.track('x')
            with self.assertRaises(DeliveryError): c.flush()
            self.assertFalse(Handler.redirected)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_timeout_and_concurrent_shutdown(self):
        import time
        from archway_connections import DeliveryError
        entered = threading.Event()
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                entered.set()
                time.sleep(.2)
                try:
                    self.send_response(202)
                    self.end_headers()
                except (BrokenPipeError, ConnectionResetError):
                    pass
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=.01, timeout=.05, max_retries=0)
            c.track('event', user_id='user', anonymous_id='device')
            self.assertTrue(entered.wait(1))
            with self.assertRaises(DeliveryError) as failure: c.shutdown()
            self.assertEqual(failure.exception.result.failed, 1)
            with self.assertRaises(RuntimeError): c.track('closed')
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_truncated_response_reports_failure(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.send_response(202)
                self.send_header('Content-Length', '50')
                self.end_headers()
                self.wfile.write(b'{')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, max_retries=0)
            c.track('event')
            with self.assertRaises(DeliveryError) as failure: c.flush()
            self.assertEqual(failure.exception.result.failed, 1)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_reject_remote_plaintext(self):
        with self.assertRaises(ValueError): ArchwayClient('http://example.com', 'key')

    def test_empty_response_fails(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.send_response(202)
                self.end_headers()
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, max_retries=0)
            c.track('event')
            with self.assertRaises(DeliveryError): c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_retry_after_beyond_budget_fails_without_retry(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            calls = 0
            def do_POST(self):
                self.__class__.calls += 1
                self.send_response(429)
                self.send_header('Retry-After', '30')
                self.end_headers()
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, retry_base=.05, retry_max=.1)
            c.track('event')
            with self.assertRaises(DeliveryError):
                c.flush()
            self.assertEqual(Handler.calls, 1)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_shutdown_drains_after_background_error(self):
        import time
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            calls = 0
            def do_POST(self):
                self.__class__.calls += 1
                self.rfile.read(int(self.headers['Content-Length']))
                if self.calls == 1:
                    self.send_response(400)
                    self.end_headers()
                else:
                    self.send_response(202)
                    self.end_headers()
                    self.wfile.write(b'{"results":[{"status":"accepted"}]}')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=.02, max_retries=0)
            c.track('first')
            deadline = time.monotonic() + 2
            while not c._background_failed and time.monotonic() < deadline:
                time.sleep(.005)
            self.assertTrue(c._background_failed)
            c.track('second', traits={'email': 'a@example.com'})
            with self.assertRaises(DeliveryError) as failure:
                c.shutdown()
            self.assertEqual((failure.exception.result.failed, failure.exception.result.accepted), (1, 1))
            self.assertEqual(Handler.calls, 2)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_oversize_event_rejected(self):
        c = ArchwayClient('http://127.0.0.1:1', 'key', flush_interval=0)
        with self.assertRaises(ValueError):
            c.track('large', properties={'data': 'x' * (480 * 1024)})
        c.shutdown()

    def test_exact_byte_boundary_is_drained(self):
        from unittest.mock import patch
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"results":[{"status":"accepted"}]}')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0)
            with patch('archway_connections.json.dumps', return_value='x' * (480 * 1024 - 14)):
                c.track('boundary')
            self.assertEqual(c.flush().accepted, 1)
            with patch('archway_connections.json.dumps', return_value='x' * (480 * 1024 - 13)):
                with self.assertRaises(ValueError):
                    c.track('too-large')
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_flush_snapshot_leaves_concurrent_enqueue(self):
        entered = threading.Event()
        release = threading.Event()
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                entered.set()
                release.wait(2)
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"results":[{"status":"accepted"}]}')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0)
            c.track('first')
            results = []
            worker = threading.Thread(target=lambda: results.append(c.flush()))
            worker.start()
            self.assertTrue(entered.wait(1))
            c.track('later')
            release.set()
            worker.join(2)
            self.assertFalse(worker.is_alive())
            self.assertEqual(results[0].accepted, 1)
            self.assertEqual(c.shutdown().accepted, 1)
        finally:
            release.set()
            server.shutdown()
            server.server_close()
            thread.join()

    def test_review_receipts_and_http_400(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            mode = 'rejected'
            def do_POST(self):
                events = json.loads(self.rfile.read(int(self.headers['Content-Length'])))['events']
                ids = [event['event_id'] for event in events]
                if self.mode == 'rejected':
                    status = 400
                    body = {'results': [{'event_id': value, 'status': 'rejected'} for value in ids]}
                elif self.mode in ('accepted', 'duplicate', 'dropped_guardrail'):
                    status = 400
                    body = {'results': [{'status': self.mode}, {'status': 'rejected' if self.mode != 'dropped_guardrail' else self.mode}]}
                elif self.mode == 'reordered':
                    status = 202
                    body = {'results': [{'event_id': value, 'status': 'accepted'} for value in reversed(ids)]}
                elif self.mode == 'null_id':
                    status = 202
                    body = {'results': [{'event_id': None, 'status': 'accepted'} for _ in ids]}
                elif self.mode == 'wrong_id':
                    status = 202
                    body = {'results': [{'event_id': 'wrong', 'status': 'accepted'} for _ in ids]}
                else:
                    status = 202
                    body = {'results': None, 'accepted': len(ids), 'rejected': 0}
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, max_retries=0)
            for mode in ('rejected', 'accepted', 'duplicate', 'dropped_guardrail', 'reordered', 'wrong_id', 'null_id', 'malformed'):
                Handler.mode = mode
                c.track('one')
                c.track('two')
                if mode == 'reordered':
                    self.assertEqual(c.flush().accepted, 2)
                else:
                    with self.assertRaises(DeliveryError) as failure:
                        c.flush()
                    self.assertEqual(failure.exception.result.rejected if mode == 'rejected' else failure.exception.result.failed, 2)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_review_background_publication_and_recursion(self):
        from unittest.mock import patch
        from archway_connections import DeliveryError
        c = ArchwayClient('http://127.0.0.1:1', 'key', flush_interval=0, max_retries=0)
        c.track('event')
        with patch.object(c, '_request', side_effect=RecursionError):
            try:
                c._flush(background=True)
            except DeliveryError:
                pass
        with self.assertRaises(DeliveryError) as failure:
            c.flush()
        self.assertEqual(failure.exception.result.failed, 1)

    def test_review_slow_response_deadline(self):
        import time
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(202)
                self.end_headers()
                try:
                    for byte in b'{"accepted":1}':
                        self.wfile.write(bytes([byte]))
                        self.wfile.flush()
                        time.sleep(.04)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, timeout=.12, max_retries=0)
            c.track('event')
            start = time.monotonic()
            with self.assertRaises(DeliveryError):
                c.flush()
            self.assertLess(time.monotonic() - start, .4)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_review_worker_survives_response_exception(self):
        import time
        from unittest.mock import patch
        from archway_connections import DeliveryError
        c = ArchwayClient('http://127.0.0.1:1', 'key', flush_interval=.01, max_retries=0)
        with patch.object(c, '_request', side_effect=[RecursionError(), (202, None, b'{"accepted":1}')]):
            c.track('first')
            deadline = time.monotonic() + 2
            while not c._background_failed and time.monotonic() < deadline:
                time.sleep(.005)
            self.assertTrue(c._background_failed)
            self.assertTrue(c._thread.is_alive())
            c.track('second')
            with self.assertRaises(DeliveryError) as failure:
                c.shutdown()
            self.assertEqual((failure.exception.result.failed, failure.exception.result.accepted), (1, 1))

    def test_review_non_success_does_not_read_body_or_retry_400(self):
        from archway_connections import DeliveryError
        class Handler(BaseHTTPRequestHandler):
            status = 302
            calls = 0
            def do_POST(self):
                self.__class__.calls += 1
                self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(self.status)
                self.send_header('Content-Length', '100')
                self.end_headers()
                self.wfile.write(b'{')
                self.wfile.flush()
                if self.status == 400:
                    import time
                    time.sleep(.4)
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient('http://127.0.0.1:%d' % server.server_port, 'key', flush_interval=0, timeout=.2, max_retries=2, retry_base=.01)
            for status in (302, 400):
                Handler.status = status
                c.track('event')
                with self.assertRaises(DeliveryError):
                    c.flush()
            self.assertEqual(Handler.calls, 2)
            c.shutdown()
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_review_nonfinite_config_rejected(self):
        for option in ('timeout', 'flush_interval', 'retry_base', 'retry_max'):
            with self.subTest(option=option):
                with self.assertRaises(ValueError):
                    ArchwayClient('http://127.0.0.1:1', 'key', **{option: float('nan')})

    def test_iso4217_money_and_webhook_signature_parity(self):
        from decimal import Decimal
        from archway_connections import (
            currency_exponent,
            sign_webhook_body,
            to_major,
            to_minor,
            verify_webhook_signature,
        )

        self.assertEqual(currency_exponent('usd'), 2)
        self.assertEqual(currency_exponent('JPY'), 0)
        self.assertEqual(currency_exponent('kwd'), 3)
        self.assertEqual(to_minor('12.34', 'USD'), 1234)
        self.assertEqual(to_minor('12.345', 'USD'), 1235)
        self.assertEqual(to_minor('-12.345', 'USD'), -1235)
        self.assertEqual(to_minor('-0.00', 'USD'), 0)
        self.assertEqual(to_minor('0000000000000000000012.34', 'USD'), 1234)
        self.assertEqual(to_minor(Decimal('1.2345'), 'KWD'), 1235)
        self.assertEqual(to_minor(Decimal('1e-100000000'), 'USD'), 0)
        self.assertIsNone(to_minor(Decimal('1e100000000'), 'USD'))
        self.assertIsNone(to_minor('١٢.٣٤', 'USD'))
        self.assertIsNone(to_minor('9' * 5000, 'USD'))
        self.assertIsNone(to_minor(10 ** 5000, 'USD'))
        self.assertEqual(to_minor('9007199254740991', 'JPY'), 9007199254740991)
        self.assertIsNone(to_minor('9007199254740992', 'JPY'))
        self.assertEqual(to_minor('1000', 'JPY'), 1000)
        self.assertIsNone(to_minor('bad', 'USD'))
        self.assertIsNone(to_minor(True, 'USD'))
        self.assertEqual(to_major(1234, 'USD'), '12.34')
        self.assertEqual(to_major(1000, 'JPY'), '1000')
        self.assertEqual(to_major(1235, 'KWD'), '1.235')

        body = '{"event_id":"purchase_1001","value_minor":4995}'
        secret = 'whsec_test_signing_secret_0001'
        sig = sign_webhook_body(body, secret, 1765900000)
        ok = verify_webhook_signature(body, sig, secret, now_sec=1765900100)
        self.assertTrue(ok.ok)
        self.assertEqual(ok.timestamp_sec, 1765900000)

        self.assertTrue(verify_webhook_signature(body, sig, secret, now_sec=1765900000, tolerance_sec=0).ok)
        self.assertFalse(verify_webhook_signature(body, sig, secret, now_sec=1765900001, tolerance_sec=0).ok)
        neg_tol = verify_webhook_signature(body, sig, secret, now_sec=1765900000, tolerance_sec=-1)
        self.assertFalse(neg_tol.ok)
        self.assertEqual(neg_tol.reason, 'invalid tolerance')

        sig_hex = sig.split('v1=', 1)[1]
        huge_t = f't={"9" * 4301},v1={sig_hex}'
        self.assertEqual(verify_webhook_signature(body, huge_t, secret, now_sec=1765900000).reason, 'missing or invalid timestamp')
        dup_t = f't=1765900000,t=99999999999999999999,v1={sig_hex}'
        self.assertEqual(verify_webhook_signature(body, dup_t, secret, now_sec=1765900000).reason, 'missing or invalid timestamp')
        from archway_connections import _HEX64_RE
        self.assertIsNone(_HEX64_RE.match(sig_hex + '\n'))
        newline_sig = f't=1765900000,v1={sig_hex[:32]}\n{sig_hex[32:]}'
        self.assertFalse(verify_webhook_signature(body, newline_sig, secret, now_sec=1765900000).ok)

        rotated = f't=1765900000,v1={"0" * 64},v1={sig_hex}'
        self.assertTrue(verify_webhook_signature(body, rotated, secret, now_sec=1765900050).ok)

        expired = verify_webhook_signature(body, sig, secret, now_sec=1765900301, tolerance_sec=300)
        self.assertFalse(expired.ok)
        self.assertEqual(expired.reason, 'signature timestamp outside tolerance window')

        tampered = verify_webhook_signature('{"tampered":true}', sig, secret, now_sec=1765900010)
        self.assertFalse(tampered.ok)
        self.assertEqual(tampered.reason, 'signature mismatch')

    def test_screen_alias_consent_order_library_and_dry_run_disabled(self):
        from archway_connections import LIBRARY_NAME, LIBRARY_VERSION

        received = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                raw = self.rfile.read(int(self.headers['Content-Length']))
                received.append((self.headers.get('User-Agent'), json.loads(raw)))
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"results":[{"status":"accepted"},{"status":"accepted"},{"status":"accepted"},{"status":"accepted"}]}')

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            c = ArchwayClient(
                f'http://127.0.0.1:{server.server_port}',
                'key',
                flush_interval=0,
                environment='preview',
                build='sha-py123',
                default_consent={'scope': 'analytics'},
            )
            c.screen('Home', category='Store', session_id='sess_1')
            c.alias('anon_py_1', user_id='user_py_1')
            c.consent('marketing', policy_revision='2026-12', analytics_storage='granted', ad_storage='granted', gpc=False, region='US')
            order_eid = c.track_order('ord_py_1001', 'usd', total='49.95', coupon='VIP10', shipping_minor=500, tax_minor=400)
            self.assertEqual(order_eid, 'purchase_ord_py_1001')
            res = c.shutdown()
            self.assertEqual(res.accepted, 4)

            ua, payload = received[0]
            self.assertEqual(ua, f'{LIBRARY_NAME}/{LIBRARY_VERSION}')
            events = payload['events']
            self.assertEqual(events[0]['type'], 'screen')
            self.assertEqual(events[0]['event_name'], 'screen_view')
            self.assertEqual(events[0]['environment'], 'preview')
            self.assertEqual(events[0]['build'], 'sha-py123')
            self.assertEqual(events[0]['identity']['session_id'], 'sess_1')
            self.assertEqual(events[0]['consent'], {'scope': 'analytics'})
            self.assertEqual(events[0]['context']['library']['name'], LIBRARY_NAME)
            self.assertEqual(events[1]['type'], 'alias')
            self.assertEqual(events[1]['properties']['previous_id'], 'anon_py_1')
            self.assertEqual(events[2]['type'], 'consent')
            self.assertEqual(events[2]['event_name'], 'consent_updated')
            self.assertEqual(events[2]['consent']['ad_storage'], 'granted')
            self.assertEqual(events[3]['event_id'], 'purchase_ord_py_1001')
            self.assertEqual(events[3]['event_name'], 'purchase')
            self.assertEqual(events[3]['properties']['currency'], 'USD')
            self.assertEqual(events[3]['properties']['value_minor'], 4995)

            dry = ArchwayClient('', '', flush_interval=0, dry_run=True)
            dry.track('dry_event', context={'library': None})
            none_eid = dry.track_order('ord_none_1', 'USD', value_minor=100, event_id=None, idempotency_key=None)
            self.assertEqual(none_eid, 'purchase_ord_none_1')
            with self.assertRaises(ValueError):
                dry.track('bad_newline', event_id='purchase_1234\n')
            with self.assertRaises(ValueError):
                dry.consent('marketing', policy_revision='p' * 129)
            with self.assertRaises(ValueError):
                dry.consent('marketing', region='r' * 17)
            with self.assertRaises(ValueError):
                dry.track('bad_consent', consent={'scope': 'analytics', 'gpc': 'yes'})
            with self.assertRaises(ValueError):
                dry.track_order('ord_unsafe', 'JPY', value_minor=9007199254740992)
            with self.assertRaises(ValueError):
                ArchwayClient('', '', flush_interval=0, dry_run=True, build='b' * 129)
            with self.assertRaises(ValueError):
                ArchwayClient('', '', flush_interval=0, dry_run=True, default_consent={'region': 'r' * 17})
            self.assertEqual(dry.shutdown().accepted, 2)

            dis = ArchwayClient('', '', flush_interval=0, disabled=True)
            dis.track('ignored_event')
            self.assertEqual(dis.shutdown().accepted, 0)
            with self.assertRaises(RuntimeError):
                dis.track('after_close')

            with self.assertRaises(ValueError):
                dry.track_order('ord_bad', 'USD', total='-5.00')
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_context_manager_flushes_and_closes_on_normal_exit(self):
        received = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                raw = self.rfile.read(int(self.headers['Content-Length']))
                received.append(json.loads(raw))
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"results":[{"status":"accepted"}]}')

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with ArchwayClient(f'http://127.0.0.1:{server.server_port}', 'key', flush_interval=0) as client:
                client.track('checkout_started', idempotency_key='ctx-normal-1', consent={'scope': 'analytics'})
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0]['events'][0]['event_name'], 'checkout_started')
            with self.assertRaises(RuntimeError):
                client.track('after_with_exit')
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_context_manager_propagates_body_exception_even_when_shutdown_fails(self):
        class BoomError(RuntimeError):
            pass

        class FailingHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                _ = self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(500)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), FailingHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with self.assertRaises(BoomError) as ctx:
                with ArchwayClient(
                    f'http://127.0.0.1:{server.server_port}',
                    'key',
                    flush_interval=0,
                    max_retries=0,
                    timeout=1,
                ) as client:
                    client.track('will_fail_flush', consent={'scope': 'analytics'})
                    raise BoomError('body error must not be swallowed')
            self.assertEqual(str(ctx.exception), 'body error must not be swallowed')
            self.assertTrue(
                any('ArchwayClient.shutdown() failed during exception exit' in note for note in getattr(ctx.exception, '__notes__', ())),
                'cleanup failure note should be attached to the active exception',
            )
            with self.assertRaises(RuntimeError):
                client.track('after_exception_exit')

            # BaseException (e.g. KeyboardInterrupt) during shutdown also must not replace the active exception.
            with self.assertRaises(BoomError) as kb_ctx:
                with ArchwayClient('', '', flush_interval=0, dry_run=True) as kb_client:
                    def interrupt_shutdown():
                        raise KeyboardInterrupt('interrupted cleanup')
                    kb_client.shutdown = interrupt_shutdown
                    raise BoomError('body error survives KeyboardInterrupt')
            self.assertEqual(str(kb_ctx.exception), 'body error survives KeyboardInterrupt')
            self.assertTrue(
                any('KeyboardInterrupt' in note for note in getattr(kb_ctx.exception, '__notes__', ())),
            )

            # Broken shutdown exception __repr__, metaclass __name__, or __notes__ = None must never mask the active exception.
            class BrokenMeta(type):
                @property
                def __name__(cls) -> str:
                    raise RuntimeError('metaclass __name__ exploded')

            class BadReprError(RuntimeError, metaclass=BrokenMeta):
                def __repr__(self) -> str:
                    raise RuntimeError('repr exploded')

            with self.assertRaises(BoomError) as notes_ctx:
                with ArchwayClient('', '', flush_interval=0, dry_run=True) as bad_client:
                    def bad_repr_shutdown():
                        raise BadReprError('cleanup failed')
                    bad_client.shutdown = bad_repr_shutdown
                    err = BoomError('body error survives broken notes')
                    err.__notes__ = None  # type: ignore[assignment]
                    raise err
            self.assertEqual(str(notes_ctx.exception), 'body error survives broken notes')

            with self.assertRaises(BoomError) as fallback_ctx:
                with ArchwayClient('', '', flush_interval=0, dry_run=True) as bad_client2:
                    def bad_repr_shutdown2():
                        raise BadReprError('cleanup failed')
                    bad_client2.shutdown = bad_repr_shutdown2
                    raise BoomError('body error survives broken metaclass')
            self.assertEqual(str(fallback_ctx.exception), 'body error survives broken metaclass')
            self.assertTrue(
                any('<unprintable cleanup exception>' in note for note in getattr(fallback_ctx.exception, '__notes__', ())),
            )
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_py_typed_marker_is_present(self):
        import importlib.resources

        self.assertTrue(importlib.resources.files('archway_connections').joinpath('py.typed').is_file())

    def test_real_connections_loopback_when_configured(self):
        import os

        host = os.environ.get('CONNECTIONS_SDK_TEST_HOST')
        key = os.environ.get('CONNECTIONS_SDK_TEST_WRITE_KEY')
        if not host or not key:
            self.skipTest('requires live Connections loopback harness')
        c = ArchwayClient(host, key, flush_interval=0)
        eid1 = c.track_order('ord_py_live_1', 'usd', total='34.50', user_id='user_py_live', consent={'scope': 'marketing'})
        eid2 = c.track_order('ord_py_live_1', 'usd', total='34.50', user_id='user_py_live', consent={'scope': 'marketing'})
        self.assertEqual(eid1, 'purchase_ord_py_live_1')
        self.assertEqual(eid1, eid2)
        c.screen('Catalog', category='Shop', consent={'scope': 'analytics'})
        c.alias('anon_py_live', user_id='user_py_live', consent={'scope': 'analytics'})
        c.consent('marketing', analytics_storage='granted', ad_storage='granted', ad_user_data='granted')
        res = c.shutdown()
        self.assertEqual((res.accepted, res.duplicated, res.rejected, res.failed), (4, 1, 0, 0))
