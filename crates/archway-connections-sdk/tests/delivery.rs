use archway_connections_sdk::{
    Backpressure, Capture, Client, Config, ConsentScope, GroupEvent, IdentifyEvent, PageEvent,
    TrackEvent, event_id,
};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

fn request(stream: &mut TcpStream) -> (String, String) {
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut headers = String::new();
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0, "unexpected EOF");
        if line == "\r\n" {
            break;
        }
        headers.push_str(&line);
    }
    let size: usize = headers
        .lines()
        .find_map(|line| line.strip_prefix("Content-Length: "))
        .unwrap()
        .parse()
        .unwrap();
    let mut body = vec![0; size];
    reader.read_exact(&mut body).unwrap();
    (headers, String::from_utf8(body).unwrap())
}

fn reply(stream: &mut TcpStream, status: u16, headers: &str, body: &str) {
    write!(stream, "HTTP/1.1 {status} Fixture\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
}

fn configured(listener: &TcpListener) -> Config {
    let mut config = Config::new(
        format!("http://{}", listener.local_addr().unwrap()),
        "loopback-write-key",
    );
    config.retry_base = Duration::ZERO;
    config.retry_max = Duration::from_secs(2);
    config.timeout = Duration::from_secs(2);
    config
}

#[test]
fn batches_typed_events_and_retries_identical_bytes_over_http() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = configured(&listener);
    config.max_batch_size = 4;
    let client = Client::new(config).unwrap();
    let receiver = thread::spawn(move || {
        let mut previous = None;
        let mut retry_started = None;
        for status in [429, 503, 202] {
            let mut stream = listener.accept().unwrap().0;
            let (headers, body) = request(&mut stream);
            assert!(headers.starts_with("POST /v1/batch HTTP/1.1\r\n"));
            assert!(headers.contains("Authorization: Bearer loopback-write-key\r\n"));
            if let Some(previous) = &previous {
                assert_eq!(&body, previous);
            }
            previous = Some(body);
            match status {
                429 => {
                    retry_started = Some(Instant::now());
                    reply(&mut stream, status, "Retry-After: 1\r\n", "");
                }
                503 => {
                    assert!(retry_started.unwrap().elapsed() >= Duration::from_millis(950));
                    reply(&mut stream, status, "Retry-After: 0\r\n", "");
                }
                _ => reply(
                    &mut stream,
                    status,
                    "",
                    r#"{"results":[{"status":"accepted"},{"status":"duplicate"},{"status":"accepted"},{"status":"rejected"}]}"#,
                ),
            }
        }
        previous.unwrap()
    });

    let mut track = TrackEvent::new("fixture_viewed");
    track.common.idempotency_key = Some("démo🔑".into());
    track.common.consent = Some(ConsentScope::Analytics);
    assert!(client.track(track).unwrap().is_queued());
    assert!(
        client
            .identify(IdentifyEvent::new("user-1"))
            .unwrap()
            .is_queued()
    );
    assert!(
        client
            .group(GroupEvent::new("group-1"))
            .unwrap()
            .is_queued()
    );
    assert!(client.page(PageEvent::new("Settings")).unwrap().is_queued());

    let stats = client.flush().unwrap();
    assert_eq!(
        (
            stats.accepted,
            stats.duplicated,
            stats.rejected,
            stats.failed
        ),
        (2, 1, 1, 0)
    );
    let body = receiver.join().unwrap();
    assert!(body.starts_with(r#"{"events":["#));
    assert_eq!(
        body.matches(r#""protocol_version":"archway.event.v1""#)
            .count(),
        4
    );
    assert!(body.contains(&event_id("démo🔑")));
    assert_eq!(
        event_id("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert!(body.contains(r#""consent":{"scope":"analytics"}"#));
    assert!(body.contains(r#""user_id":"user-1""#));
    assert!(body.contains(r#""group_id":"group-1""#));
    assert!(body.contains(r#""name":"Settings""#));
    assert_ne!(
        client.track(TrackEvent::new("same_name")).unwrap(),
        client.track(TrackEvent::new("same_name")).unwrap()
    );
    assert!(client.shutdown().is_ok());
    assert!(client.track(TrackEvent::new("closed")).is_err());
}

#[test]
fn periodic_flush_and_backpressure_include_the_request_in_flight() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = configured(&listener);
    config.max_queue_size = 1;
    config.flush_interval = Duration::from_millis(20);
    config.backpressure = Backpressure::DropNewest;
    let client = Client::new(config).unwrap();
    let (arrived, observed) = mpsc::channel();
    let (release, finish) = mpsc::channel();
    let receiver = thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        let (_, body) = request(&mut stream);
        assert!(body.contains("first_event"));
        arrived.send(()).unwrap();
        finish.recv_timeout(Duration::from_secs(2)).unwrap();
        reply(&mut stream, 401, "", "loopback-write-key");
        listener.set_nonblocking(true).unwrap();
        thread::sleep(Duration::from_millis(50));
        assert!(
            listener.accept().is_err(),
            "a permanent failure was retried"
        );
    });
    assert!(
        client
            .track(TrackEvent::new("first_event"))
            .unwrap()
            .is_queued()
    );
    observed.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(matches!(
        client.track(TrackEvent::new("over_capacity")).unwrap(),
        Capture::Dropped { .. }
    ));
    release.send(()).unwrap();
    let stats = client.shutdown().unwrap();
    assert_eq!(
        (stats.failed, stats.dropped, stats.last_status),
        (1, 1, Some(401))
    );
    receiver.join().unwrap();
}

#[test]
fn built_in_transport_restricts_plaintext_to_literal_loopback() {
    for host in [
        "http://example.test:80",
        "https://127.0.0.1:443",
        "http://127.0.0.1:80/redirect",
    ] {
        assert!(Client::new(Config::new(host, "test-key")).is_err());
    }
}

#[test]
#[ignore = "requires the real Connections loopback harness"]
fn real_connections_accepts_and_deduplicates_when_configured() {
    let host = std::env::var("CONNECTIONS_SDK_TEST_HOST").expect("missing fixture host");
    let key = std::env::var("CONNECTIONS_SDK_TEST_WRITE_KEY").expect("missing fixture write key");
    let client = Client::new(Config::new(host, key)).unwrap();
    let mut event = TrackEvent::new("rust_sdk_integration");
    event.common.idempotency_key = Some("rust-sdk-local-integration".into());
    event.common.consent = Some(ConsentScope::Analytics);
    assert_eq!(
        client.track(event.clone()).unwrap(),
        client.track(event).unwrap()
    );
    let stats = client.shutdown().unwrap();
    assert_eq!((stats.accepted, stats.duplicated, stats.failed), (1, 1, 0));
}

#[test]
fn respects_http_date_and_keeps_guardrail_counts() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = configured(&listener);
    config.retry_max = Duration::from_millis(20);
    let client = Client::new(config).unwrap();
    let receiver = thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        let (_, body) = request(&mut stream);
        assert!(body.contains("rate_limited"));
        let later = httpdate::fmt_http_date(std::time::SystemTime::now() + Duration::from_secs(10));
        reply(&mut stream, 429, &format!("Retry-After: {later}\r\n"), "");
        drop(stream);
        let mut stream = listener.accept().unwrap().0;
        let (_, body) = request(&mut stream);
        assert!(body.contains("guardrail_dropped"));
        write!(
            stream,
            "HTTP/1.1 202 Accepted\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let result = r#"{"results":[{"status":"dropped_guardrail"}]}"#;
        write!(stream, "{:x}\r\n{result}\r\n0\r\n\r\n", result.len()).unwrap();
    });
    client.track(TrackEvent::new("rate_limited")).unwrap();
    let failure = client.flush().unwrap();
    assert_eq!((failure.failed, failure.last_status), (1, Some(429)));
    client.track(TrackEvent::new("guardrail_dropped")).unwrap();
    let stats = client.shutdown().unwrap();
    assert_eq!(
        (stats.failed, stats.dropped, stats.last_status),
        (1, 1, Some(202))
    );
    receiver.join().unwrap();
}

#[test]
fn blocking_capture_flushes_partial_batches_to_make_room() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = configured(&listener);
    config.max_queue_size = 1;
    config.flush_interval = Duration::from_secs(30);
    config.backpressure = Backpressure::Block;
    let client = Client::new(config).unwrap();
    let receiver = thread::spawn(move || {
        for name in ["first_event", "second_event"] {
            let mut stream = listener.accept().unwrap().0;
            let (_, body) = request(&mut stream);
            assert!(body.contains(name));
            reply(
                &mut stream,
                202,
                "",
                r#"{"results":[{"status":"accepted"}]}"#,
            );
        }
    });
    let start = Instant::now();
    assert!(
        client
            .track(TrackEvent::new("first_event"))
            .unwrap()
            .is_queued()
    );
    assert!(
        client
            .track(TrackEvent::new("second_event"))
            .unwrap()
            .is_queued()
    );
    assert!(start.elapsed() < Duration::from_secs(4));
    assert_eq!(client.shutdown().unwrap().accepted, 2);
    receiver.join().unwrap();
}

#[test]
fn receipt_ids_match_frozen_events_even_if_guardrails_reorder_results() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = Client::new(configured(&listener)).unwrap();
    let receiver = thread::spawn(move || {
        for valid in [false, true] {
            let mut stream = listener.accept().unwrap().0;
            let (_, body) = request(&mut stream);
            let envelope: serde_json::Value = serde_json::from_str(&body).unwrap();
            let events = envelope["events"].as_array().unwrap();
            let second = &events[1]["event_id"];
            let first = if valid {
                &events[0]["event_id"]
            } else {
                second
            };
            let results = serde_json::json!({
                "results": [
                    { "status": "accepted", "event_id": second },
                    { "status": "dropped_guardrail", "event_id": first }
                ]
            });
            reply(&mut stream, 202, "", &results.to_string());
        }
    });
    client
        .track(TrackEvent::new("blocked_by_guardrail"))
        .unwrap();
    client.track(TrackEvent::new("not_blocked")).unwrap();
    let bad_receipt = client.flush().unwrap();
    let first_result = (
        bad_receipt.failed,
        bad_receipt.accepted,
        bad_receipt.dropped,
    );

    client
        .track(TrackEvent::new("blocked_by_guardrail"))
        .unwrap();
    client.track(TrackEvent::new("not_blocked")).unwrap();
    let reordered_receipt = client.shutdown().unwrap();
    receiver.join().unwrap();
    assert_eq!(first_result, (2, 0, 0));
    assert_eq!(
        (
            reordered_receipt.failed,
            reordered_receipt.accepted,
            reordered_receipt.dropped
        ),
        (2, 1, 1)
    );
}

#[test]
fn known_400_does_not_retry_incomplete_content_length_or_timed_out_chunks() {
    for chunked in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut config = configured(&listener);
        config.timeout = Duration::from_millis(250);
        let client = Client::new(config).unwrap();
        let receiver = thread::spawn(move || {
            let mut stream = listener.accept().unwrap().0;
            let _ = request(&mut stream);
            if chunked {
                stream
                    .write_all(
                        b"HTTP/1.1 400 Bad Request\r\nTransfer-Encoding: chunked\r\n\r\n20\r\n{",
                    )
                    .unwrap();
                thread::sleep(Duration::from_millis(600));
            } else {
                stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 32\r\n\r\n{")
                    .unwrap();
            }
            drop(stream);
            thread::sleep(Duration::from_millis(75));
            listener.set_nonblocking(true).unwrap();
            assert!(listener.accept().is_err(), "a known 400 status was retried");
        });
        client
            .track(TrackEvent::new("invalid_fixture_event"))
            .unwrap();
        let stats = client.shutdown().unwrap();
        receiver.join().unwrap();
        assert_eq!((stats.failed, stats.last_status), (1, Some(400)));
    }
}

#[test]
fn refuses_partial_or_null_receipt_ids_and_accepted_400_receipts() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = Client::new(configured(&listener)).unwrap();
    let receiver = thread::spawn(move || {
        for attempt in 1..=4 {
            let mut stream = listener.accept().unwrap().0;
            let (_, body) = request(&mut stream);
            let envelope: serde_json::Value = serde_json::from_str(&body).unwrap();
            let events = envelope["events"].as_array().unwrap();
            let id = |i: usize| &events[i]["event_id"];
            let results = match attempt {
                1 => {
                    serde_json::json!([{"status":"accepted","event_id": id(0)}, {"status":"accepted"}])
                }
                2 => {
                    serde_json::json!([{"status":"accepted","event_id":null}, {"status":"accepted","event_id":null}])
                }
                3 => {
                    serde_json::json!([{"status":"accepted","event_id":id(0)}, {"status":"accepted","event_id":id(1)}])
                }
                _ => {
                    serde_json::json!([{"status":"rejected","event_id":id(0)}, {"status":"rejected","event_id":id(1)}])
                }
            };
            reply(
                &mut stream,
                if attempt >= 3 { 400 } else { 202 },
                "",
                &serde_json::json!({"results":results}).to_string(),
            );
        }
    });
    for _ in 0..4 {
        client.track(TrackEvent::new("first_event")).unwrap();
        client.track(TrackEvent::new("second_event")).unwrap();
        client.flush().unwrap();
    }
    receiver.join().unwrap();
    let stats = client.shutdown().unwrap();
    assert_eq!(
        (
            stats.failed,
            stats.accepted,
            stats.rejected,
            stats.last_status
        ),
        (6, 0, 2, Some(400))
    );
}
