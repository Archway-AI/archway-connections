use archway_connections_sdk::{
    AliasEvent, Backpressure, Capture, Client, Config, ConsentBlock, ConsentEvent, ConsentScope,
    Error, GroupEvent, IdentifyEvent, LIBRARY_NAME, LIBRARY_VERSION, MAX_SAFE_MINOR_UNITS,
    OrderEvent, OrderItem, PageEvent, PurposeState, ScreenEvent, TrackEvent, currency_exponent,
    event_id, sign_webhook_body, to_major, to_minor, verify_webhook_signature,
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

    let mut order = OrderEvent::from_total("ord_rust_1001", "usd", "49.95");
    order.common.identity.user_id = Some("user_rust_1".into());
    order.common.consent = Some(ConsentScope::Marketing);
    order.items.push(OrderItem {
        item_id: "sku_1".into(),
        name: Some("Ceramic Mug".into()),
        quantity: Some(2),
        price_minor: Some(2498),
        category: None,
        brand: None,
        variant: None,
    });
    let first_order = client.track_order(order.clone()).unwrap();
    assert_eq!(first_order.event_id(), "purchase_ord_rust_1001");
    assert_eq!(first_order, client.track_order(order).unwrap());

    let mut screen = ScreenEvent::new("Checkout");
    screen.category = Some("Store".into());
    assert!(client.screen(screen).unwrap().is_queued());

    let mut alias = AliasEvent::new("anon_rust_01");
    alias.common.identity.user_id = Some("user_rust_1".into());
    assert!(client.alias(alias).unwrap().is_queued());

    let mut block = ConsentBlock::new(ConsentScope::Marketing);
    block.analytics_storage = Some(PurposeState::Granted);
    block.ad_storage = Some(PurposeState::Granted);
    block.ad_user_data = Some(PurposeState::Granted);
    block.gpc = Some(false);
    block.region = Some("US-TX".into());
    assert!(
        client
            .consent(ConsentEvent::new(block))
            .unwrap()
            .is_queued()
    );

    let stats = client.shutdown().unwrap();
    assert_eq!((stats.accepted, stats.duplicated, stats.failed), (5, 2, 0));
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

#[test]
fn converts_iso_4217_money_without_floating_point_drift() {
    assert_eq!(currency_exponent("usd"), 2);
    assert_eq!(currency_exponent("JPY"), 0);
    assert_eq!(currency_exponent("kwd"), 3);

    assert_eq!(to_minor("12.34", "USD"), Some(1234));
    assert_eq!(to_minor("12.345", "USD"), Some(1235));
    assert_eq!(to_minor("12.344", "USD"), Some(1234));
    assert_eq!(to_minor("1000", "JPY"), Some(1000));
    assert_eq!(to_minor("1000.5", "JPY"), Some(1001));
    assert_eq!(to_minor("1.2345", "KWD"), Some(1235));
    assert_eq!(to_minor("-5.50", "EUR"), Some(-550));
    assert_eq!(to_minor("-12.345", "USD"), Some(-1235));
    assert_eq!(to_minor("-0.00", "USD"), Some(0));
    assert_eq!(to_minor("000000000000000000000012.34", "USD"), Some(1234));
    assert_eq!(
        to_minor("9007199254740991", "JPY"),
        Some(MAX_SAFE_MINOR_UNITS)
    );
    assert_eq!(to_minor("9007199254740992", "JPY"), None);
    assert_eq!(to_minor(&"9".repeat(500), "USD"), None);
    assert_eq!(to_minor("abc", "USD"), None);
    assert_eq!(to_minor("12.", "USD"), None);
    assert_eq!(to_minor("", "USD"), None);

    assert_eq!(to_major(1234, "USD"), "12.34");
    assert_eq!(to_major(1000, "JPY"), "1000");
    assert_eq!(to_major(1235, "KWD"), "1.235");
    assert_eq!(to_major(-505, "USD"), "-5.05");
}

#[test]
fn signs_and_verifies_webhooks_with_rotation_and_replay_window() {
    let body = r#"{"event_id":"purchase_1001","value_minor":4995}"#;
    let secret = "whsec_test_signing_secret_0001";
    let header = sign_webhook_body(body, secret, 1_765_900_000);
    assert!(header.starts_with("t=1765900000,v1="));

    let valid = verify_webhook_signature(body, Some(&header), secret, 1_765_900_120, None);
    assert!(valid.ok);
    assert_eq!(valid.timestamp_sec, Some(1_765_900_000));

    let zero_tol_exact =
        verify_webhook_signature(body, Some(&header), secret, 1_765_900_000, Some(0));
    assert!(zero_tol_exact.ok);
    let zero_tol_off =
        verify_webhook_signature(body, Some(&header), secret, 1_765_900_001, Some(0));
    assert!(!zero_tol_off.ok);

    let sig_hex = header.split("v1=").nth(1).unwrap();
    let overflow_dup = format!("t=1765900000,t=99999999999999999999,v1={sig_hex}");
    assert_eq!(
        verify_webhook_signature(body, Some(&overflow_dup), secret, 1_765_900_000, None).reason,
        Some("missing or invalid timestamp")
    );
    let invalid_dup = format!("t=1765900000,t=not_a_number,v1={sig_hex}");
    assert_eq!(
        verify_webhook_signature(body, Some(&invalid_dup), secret, 1_765_900_000, None).reason,
        Some("missing or invalid timestamp")
    );
    assert!(!verify_webhook_signature(body, Some(&header), secret, i64::MIN, Some(300)).ok);

    let rotated = format!("t=1765900000,v1={},v1={}", "0".repeat(64), sig_hex);
    assert!(verify_webhook_signature(body, Some(&rotated), secret, 1_765_900_050, Some(300)).ok);

    let expired = verify_webhook_signature(body, Some(&header), secret, 1_765_900_301, Some(300));
    assert!(!expired.ok);
    assert_eq!(
        expired.reason,
        Some("signature timestamp outside tolerance window")
    );

    let tampered = verify_webhook_signature(
        r#"{"tampered":true}"#,
        Some(&header),
        secret,
        1_765_900_010,
        None,
    );
    assert!(!tampered.ok);
    assert_eq!(tampered.reason, Some("signature mismatch"));

    assert_eq!(
        verify_webhook_signature(body, None, secret, 1_765_900_010, None).reason,
        Some("missing signature header")
    );
    assert_eq!(
        verify_webhook_signature(body, Some(&header), "", 1_765_900_010, None).reason,
        Some("missing signing secret")
    );
}

#[test]
fn captures_screen_alias_consent_order_library_and_dry_run_disabled() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = configured(&listener);
    config.build = Some("sha-abc123".into());
    config.default_consent = Some(ConsentBlock::new(ConsentScope::Analytics));
    config.max_batch_size = 4;
    let client = Client::new(config).unwrap();

    let receiver = thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        let (headers, body) = request(&mut stream);
        assert!(headers.contains(&format!("User-Agent: {LIBRARY_NAME}/{LIBRARY_VERSION}\r\n")));
        reply(
            &mut stream,
            202,
            "",
            r#"{"results":[{"status":"accepted"},{"status":"accepted"},{"status":"accepted"},{"status":"accepted"}]}"#,
        );
        body
    });

    let mut screen = ScreenEvent::new("Home");
    screen.category = Some("Main".into());
    assert!(client.screen(screen).unwrap().is_queued());

    let mut alias = AliasEvent::new("anon_prev_1");
    alias.common.identity.user_id = Some("usr_1".into());
    assert!(client.alias(alias).unwrap().is_queued());

    let mut block = ConsentBlock::new(ConsentScope::Marketing);
    block.policy_revision = Some("2026-12".into());
    block.analytics_storage = Some(PurposeState::Granted);
    block.ad_storage = Some(PurposeState::Granted);
    block.gpc = Some(false);
    block.region = Some("US".into());
    assert!(
        client
            .consent(ConsentEvent::new(block))
            .unwrap()
            .is_queued()
    );

    let mut order = OrderEvent::from_total("ord_9001", "jpy", "1500");
    order.coupon = Some("VIP10".into());
    order.shipping_minor = Some(200);
    order.tax_minor = Some(150);
    let captured_order = client.track_order(order).unwrap();
    assert_eq!(captured_order.event_id(), "purchase_ord_9001");

    let stats = client.shutdown().unwrap();
    assert_eq!((stats.accepted, stats.failed), (4, 0));

    let body: serde_json::Value = serde_json::from_str(&receiver.join().unwrap()).unwrap();
    let events = body["events"].as_array().unwrap();
    assert_eq!(events.len(), 4);
    assert_eq!(events[0]["type"], "screen");
    assert_eq!(events[0]["event_name"], "screen_view");
    assert_eq!(events[0]["build"], "sha-abc123");
    assert_eq!(events[0]["consent"]["scope"], "analytics");
    assert_eq!(events[0]["context"]["library"]["name"], LIBRARY_NAME);
    assert_eq!(events[1]["type"], "alias");
    assert_eq!(events[1]["properties"]["previous_id"], "anon_prev_1");
    assert_eq!(events[2]["type"], "consent");
    assert_eq!(events[2]["event_name"], "consent_updated");
    assert_eq!(events[2]["consent"]["policy_revision"], "2026-12");
    assert_eq!(events[2]["consent"]["ad_storage"], "granted");
    assert_eq!(events[3]["event_id"], "purchase_ord_9001");
    assert_eq!(events[3]["event_name"], "purchase");
    assert_eq!(events[3]["properties"]["currency"], "JPY");
    assert_eq!(events[3]["properties"]["value_minor"], 1500);
    assert_eq!(events[3]["properties"]["coupon"], "VIP10");

    let mut dry_cfg = Config::new("", "");
    dry_cfg.dry_run = true;
    let dry_client = Client::new(dry_cfg).unwrap();
    assert!(
        dry_client
            .track(TrackEvent::new("dry_event"))
            .unwrap()
            .is_queued()
    );
    let dry_stats = dry_client.shutdown().unwrap();
    assert_eq!(
        (dry_stats.accepted, dry_stats.failed, dry_stats.last_status),
        (1, 0, Some(202))
    );

    let mut disabled_cfg = Config::new("", "");
    disabled_cfg.disabled = true;
    let disabled_client = Client::new(disabled_cfg).unwrap();
    assert!(
        !disabled_client
            .track(TrackEvent::new("ignored_event"))
            .unwrap()
            .is_queued()
    );
    let dis_stats = disabled_client.shutdown().unwrap();
    assert_eq!((dis_stats.accepted, dis_stats.failed), (0, 0));
    assert_eq!(
        disabled_client.track(TrackEvent::new("after_close")),
        Err(Error::Closed)
    );

    let mut slash_host = Config::new("////", "");
    slash_host.dry_run = true;
    assert_eq!(Client::new(slash_host).err(), Some(Error::InvalidConfig));

    let mut long_build = Config::new("", "");
    long_build.dry_run = true;
    long_build.build = Some("b".repeat(129));
    assert_eq!(Client::new(long_build).err(), Some(Error::InvalidConfig));

    let mut bad_default_consent = Config::new("", "");
    bad_default_consent.dry_run = true;
    let mut bad_block = ConsentBlock::new(ConsentScope::Analytics);
    bad_block.region = Some("R".repeat(17));
    bad_default_consent.default_consent = Some(bad_block);
    assert_eq!(
        Client::new(bad_default_consent).err(),
        Some(Error::InvalidConfig)
    );

    let mut bad_consent_rev = ConsentBlock::new(ConsentScope::Marketing);
    bad_consent_rev.policy_revision = Some("p".repeat(129));
    assert_eq!(
        dry_client.consent(ConsentEvent::new(bad_consent_rev)),
        Err(Error::InvalidEvent)
    );

    let bad_order = OrderEvent::from_total("ord_bad", "USD", "-10.00");
    assert!(dry_client.track_order(bad_order).is_err());

    let unsafe_order = OrderEvent::from_minor("ord_big", "JPY", MAX_SAFE_MINOR_UNITS + 1);
    assert!(dry_client.track_order(unsafe_order).is_err());
}

#[test]
fn replaces_null_context_library_with_sdk_metadata() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = Client::new(configured(&listener)).unwrap();
    let receiver = thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        let (_, body) = request(&mut stream);
        reply(
            &mut stream,
            202,
            "",
            r#"{"results":[{"status":"accepted"}]}"#,
        );
        body
    });
    let mut event = TrackEvent::new("null_lib_check");
    event
        .common
        .context
        .insert("library".into(), serde_json::Value::Null);
    client.track(event).unwrap();
    assert_eq!(client.shutdown().unwrap().accepted, 1);
    let body: serde_json::Value = serde_json::from_str(&receiver.join().unwrap()).unwrap();
    assert_eq!(
        body["events"][0]["context"]["library"]["name"],
        LIBRARY_NAME
    );
}

#[test]
#[ignore = "requires cross-sdk webhook env"]
fn cross_sdk_webhook_matches_spec_when_configured() {
    let body = std::env::var("CONNECTIONS_WEBHOOK_TEST_BODY").expect("missing webhook body");
    let secret = std::env::var("CONNECTIONS_WEBHOOK_TEST_SECRET").expect("missing webhook secret");
    let ts: i64 = std::env::var("CONNECTIONS_WEBHOOK_TEST_TS")
        .expect("missing webhook ts")
        .parse()
        .unwrap();
    let expected = std::env::var("CONNECTIONS_WEBHOOK_TEST_SIG").expect("missing webhook sig");
    assert_eq!(sign_webhook_body(&body, &secret, ts), expected);
    let verified = verify_webhook_signature(&body, Some(&expected), &secret, ts + 10, Some(300));
    assert!(verified.ok);
    assert_eq!(verified.timestamp_sec, Some(ts));
}
