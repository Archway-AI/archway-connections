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
