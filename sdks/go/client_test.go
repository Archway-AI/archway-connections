package connections

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoopbackEnvelope(t *testing.T) {
	var got map[string][]map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/batch" || r.Header.Get("Authorization") != "Bearer key" {
			t.Error("wrong request")
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Error(err)
		}
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"}]}`))
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Track(context.Background(), "purchase", EventOptions{IdempotencyKey: "unique", Consent: map[string]any{"scope": "analytics"}})
	if err != nil {
		t.Fatal(err)
	}
	result, err := c.Flush(context.Background())
	if err != nil || result.Accepted != 1 {
		t.Fatalf("flush: %+v %v", result, err)
	}
	hash := sha256.Sum256([]byte("unique"))
	if got["events"][0]["event_id"] != hex.EncodeToString(hash[:]) {
		t.Fatal(got)
	}
	if err := c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestRetryFrozenPartialAndQueue(t *testing.T) {
	var bodies [][]byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		bodies = append(bodies, b)
		if len(bodies) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(429)
			return
		}
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"},{"status":"dropped_guardrail"}]}`))
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true, MaxRetries: 1, MaxQueueSize: 2, MaxBatchSize: 2})
	if err != nil {
		t.Fatal(err)
	}
	props := map[string]any{"value": 1}
	_, err = c.Track(context.Background(), "one", EventOptions{Properties: props})
	if err != nil {
		t.Fatal(err)
	}
	props["value"] = 2
	a, _ := c.Track(context.Background(), "two", EventOptions{})
	if a == "" {
		t.Fatal("missing id")
	}
	if _, err = c.Track(context.Background(), "overflow", EventOptions{}); err == nil {
		t.Fatal("expected queue full")
	}
	result, err := c.Flush(context.Background())
	if err == nil || result.Accepted != 1 || result.Rejected != 1 {
		t.Fatalf("%+v %v", result, err)
	}
	if len(bodies) != 2 || !bytes.Equal(bodies[0], bodies[1]) || !bytes.Contains(bodies[0], []byte(`"value":1`)) {
		t.Fatal("payload not frozen")
	}
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err = c.Track(context.Background(), "closed", EventOptions{}); err == nil {
		t.Fatal("expected closed")
	}
}
func TestRedirectAndCancellation(t *testing.T) {
	var redirected atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/other" {
			redirected.Store(true)
		}
		http.Redirect(w, r, "/other", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "secret", DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "x", EventOptions{})
	if _, err = c.Flush(context.Background()); err == nil {
		t.Fatal("redirect accepted")
	}
	if redirected.Load() {
		t.Fatal("redirect followed")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err = c.Track(ctx, "x", EventOptions{}); err == nil {
		t.Fatal("cancel ignored")
	}
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}
func TestConcurrentEnqueueFlushClose(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Events []json.RawMessage `json:"events"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		_ = json.NewEncoder(w).Encode(map[string]int{"accepted": len(payload.Events)})
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", FlushInterval: time.Millisecond, MaxQueueSize: 1000})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				_, _ = c.Track(context.Background(), "event", EventOptions{})
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 5; i++ {
			_, _ = c.Flush(context.Background())
		}
	}()
	wg.Wait()
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestTimeoutAndCloseContext(t *testing.T) {
	entered := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		time.Sleep(150 * time.Millisecond)
		w.WriteHeader(202)
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", FlushInterval: time.Millisecond, Timeout: 50 * time.Millisecond, DisableRetries: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "event", EventOptions{UserID: "user", AnonymousID: "device"})
	<-entered
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	if err = c.Close(ctx); err == nil {
		t.Fatal("expected timeout")
	}
	time.Sleep(100 * time.Millisecond)
	if err = c.Close(context.Background()); err == nil {
		t.Fatal("expected background failure")
	}
}

func TestTruncatedResponseReportsFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "50")
		w.WriteHeader(202)
		_, _ = w.Write([]byte("{"))
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "event", EventOptions{})
	result, err := c.Flush(context.Background())
	if err == nil || result.Failed != 1 {
		t.Fatalf("%+v %v", result, err)
	}
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestRejectRemotePlaintextAndEmptyResponse(t *testing.T) {
	if _, err := NewClient(Config{Host: "http://example.com", WriteKey: "key"}); err == nil {
		t.Error("remote plaintext accepted")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(202) }))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "event", EventOptions{})
	if _, err = c.Flush(context.Background()); err == nil {
		t.Fatal("empty response accepted")
	}
}

func TestRetryAfterBudgetAndOversize(t *testing.T) {
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(429)
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true, RetryMax: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c.Track(context.Background(), "large", EventOptions{Properties: map[string]any{"data": strings.Repeat("x", maxBatchBytes)}}); err == nil {
		t.Fatal("oversize accepted")
	}
	_, _ = c.Track(context.Background(), "event", EventOptions{})
	if _, err = c.Flush(context.Background()); err == nil || calls.Load() != 1 {
		t.Fatalf("retry budget: %v calls %d", err, calls.Load())
	}
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}
func TestShutdownDrainsAfterBackgroundError(t *testing.T) {
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		if calls.Add(1) == 1 {
			w.WriteHeader(400)
			return
		}
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"}]}`))
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", FlushInterval: 10 * time.Millisecond, DisableRetries: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "first", EventOptions{})
	deadline := time.Now().Add(time.Second)
	for {
		c.mu.Lock()
		failed := c.backgroundFailed
		c.mu.Unlock()
		if failed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("background error missing")
		}
		time.Sleep(time.Millisecond)
	}
	_, _ = c.Identify(context.Background(), EventOptions{Traits: map[string]any{"email": "a@example.com"}})
	err = c.Close(context.Background())
	var delivery *DeliveryError
	if !errors.As(err, &delivery) || delivery.Result.Failed != 1 || delivery.Result.Accepted != 1 || calls.Load() != 2 {
		t.Fatalf("shutdown: %v calls %d", err, calls.Load())
	}
}

func TestExactByteBoundaryDrains(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"}]}`))
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	c.queue = append(c.queue, bytes.Repeat([]byte("x"), maxBatchBytes-14))
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	result, err := c.Flush(ctx)
	if err != nil || result.Accepted != 1 {
		t.Fatalf("boundary: %+v %v", result, err)
	}
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestFlushSnapshotLeavesConcurrentEnqueue(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"}]}`))
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "first", EventOptions{})
	results := make(chan FlushResult, 1)
	errs := make(chan error, 1)
	go func() { r, e := c.Flush(context.Background()); results <- r; errs <- e }()
	<-entered
	_, _ = c.Track(context.Background(), "later", EventOptions{})
	close(release)
	result := <-results
	if err = <-errs; err != nil || result.Accepted != 1 {
		t.Fatalf("flush: %+v %v", result, err)
	}
	c.mu.Lock()
	queued := len(c.queue)
	c.mu.Unlock()
	if queued != 1 {
		t.Fatalf("expected 1 pending, got %d", queued)
	}
	if err = c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestReviewReceiptsAndHTTP400(t *testing.T) {
	mode := "rejected"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Events []struct {
				ID string `json:"event_id"`
			} `json:"events"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		ids := []string{payload.Events[0].ID, payload.Events[1].ID}
		switch mode {
		case "rejected":
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]string{{"event_id": ids[0], "status": "rejected"}, {"event_id": ids[1], "status": "rejected"}}})
		case "accepted", "duplicate", "dropped_guardrail":
			w.WriteHeader(400)
			second := "rejected"
			if mode == "dropped_guardrail" {
				second = mode
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]string{{"status": mode}, {"status": second}}})
		case "reordered":
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]string{{"event_id": ids[1], "status": "accepted"}, {"event_id": ids[0], "status": "accepted"}}})
		case "null_id":
			_, _ = w.Write([]byte(`{"results":[{"event_id":null,"status":"accepted"},{"event_id":null,"status":"accepted"}]}`))
		case "wrong":
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]string{{"event_id": "wrong", "status": "accepted"}, {"event_id": ids[1], "status": "accepted"}}})
		default:
			_, _ = w.Write([]byte(`{"results":null,"accepted":2,"rejected":0}`))
		}
	}))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true, DisableRetries: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, mode = range []string{"rejected", "accepted", "duplicate", "dropped_guardrail", "reordered", "wrong", "null_id", "malformed"} {
		_, _ = c.Track(context.Background(), "one", EventOptions{})
		_, _ = c.Track(context.Background(), "two", EventOptions{})
		result, err := c.Flush(context.Background())
		if mode == "reordered" {
			if err != nil || result.Accepted != 2 {
				t.Fatalf("%s %+v %v", mode, result, err)
			}
		} else if err == nil || (mode == "rejected" && result.Rejected != 2) || (mode != "rejected" && result.Failed != 2) {
			t.Fatalf("%s %+v %v", mode, result, err)
		}
	}
}
func TestReviewBackgroundPublishesBeforeDrainRelease(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(400) }))
	defer server.Close()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true, DisableRetries: true})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Track(context.Background(), "event", EventOptions{})
	_, _ = c.flush(context.Background(), true)
	result, err := c.Flush(context.Background())
	if err == nil || result.Failed != 1 {
		t.Fatalf("background failure lost: %+v %v", result, err)
	}
}

func TestFlushReleasesConsumedPayloadReferences(t *testing.T) {
	received := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var batch struct {
			Events []struct {
				ID string `json:"event_id"`
			} `json:"events"`
		}
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil || len(batch.Events) != 1 {
			t.Error("expected one intact event", err)
			w.WriteHeader(400)
			return
		}
		received <- batch.Events[0].ID
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"}]}`))
	}))
	defer server.Close()
	ctx := context.Background()
	c, err := NewClient(Config{Host: server.URL, WriteKey: "key", DisableTimer: true, MaxBatchSize: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	var ids []string
	for _, name := range []string{"first", "second"} {
		id, err := c.Track(ctx, name, EventOptions{})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	// Hold the original slice to observe references even after the queue is resliced.
	backing := c.queue
	if result, err := c.Flush(ctx); err != nil || result.Accepted != 2 {
		t.Fatalf("flush: %+v %v", result, err)
	}
	close(received)
	for i, want := range ids {
		if id := <-received; id != want {
			t.Errorf("payload %d changed during delivery", i)
		}
		if backing[i] != nil {
			t.Errorf("queue retained delivered payload %d", i)
		}
	}
}

func TestISO4217MoneyAndWebhookSignatures(t *testing.T) {
	if CurrencyExponent("usd") != 2 || CurrencyExponent("JPY") != 0 || CurrencyExponent("kwd") != 3 {
		t.Fatal("unexpected currency exponents")
	}
	if m, ok := ToMinor("12.345", "USD"); !ok || m != 1235 {
		t.Fatalf("expected 1235, got %d %v", m, ok)
	}
	if m, ok := ToMinor("-12.345", "USD"); !ok || m != -1235 {
		t.Fatalf("expected -1235, got %d %v", m, ok)
	}
	if m, ok := ToMinor("-0.00", "USD"); !ok || m != 0 {
		t.Fatalf("expected 0, got %d %v", m, ok)
	}
	if m, ok := ToMinor("0000000000000000000012.34", "USD"); !ok || m != 1234 {
		t.Fatalf("expected 1234, got %d %v", m, ok)
	}
	if m, ok := ToMinor("9007199254740991", "JPY"); !ok || m != MaxSafeMinorUnits {
		t.Fatalf("expected max safe int, got %d %v", m, ok)
	}
	if _, ok := ToMinor("9007199254740992", "JPY"); ok {
		t.Fatal("expected >MaxSafeMinorUnits rejection")
	}
	if _, ok := ToMinor(strings.Repeat("9", 500), "USD"); ok {
		t.Fatal("expected huge digit string rejection")
	}
	if m, ok := ToMinor("1000", "JPY"); !ok || m != 1000 {
		t.Fatalf("expected 1000, got %d %v", m, ok)
	}
	if m, ok := ToMinor("1.2345", "KWD"); !ok || m != 1235 {
		t.Fatalf("expected 1235, got %d %v", m, ok)
	}
	if _, ok := ToMinor("invalid", "USD"); ok {
		t.Fatal("expected invalid decimal rejection")
	}
	if ToMajor(1234, "USD") != "12.34" || ToMajor(1000, "JPY") != "1000" || ToMajor(1235, "KWD") != "1.235" {
		t.Fatal("unexpected ToMajor formatting")
	}

	body := `{"event_id":"purchase_1001","value_minor":4995}`
	secret := "whsec_test_signing_secret_0001"
	sig := SignWebhookBody(body, secret, 1765900000)
	res := VerifyWebhookSignature(body, sig, secret, 1765900100, DefaultWebhookToleranceSec)
	if !res.OK || res.TimestampSec != 1765900000 {
		t.Fatalf("expected valid webhook signature, got %+v", res)
	}
	if !VerifyWebhookSignature(body, sig, secret, 1765900000, 0).OK {
		t.Fatal("expected zero-tolerance exact match")
	}
	if VerifyWebhookSignature(body, sig, secret, 1765900001, 0).OK {
		t.Fatal("expected zero-tolerance +1s rejection")
	}
	negTol := VerifyWebhookSignature(body, sig, secret, 1765900000, -1)
	if negTol.OK || negTol.Reason != "invalid tolerance" {
		t.Fatalf("expected negative tolerance rejection, got %+v", negTol)
	}
	maxSig := SignWebhookBody(body, secret, MaxSafeMinorUnits)
	if VerifyWebhookSignature(body, maxSig, secret, -1, 300).OK {
		t.Fatal("expected int64 overflow boundary rejection")
	}
	if VerifyWebhookSignature(body, sig, secret, math.MinInt64, 300).OK {
		t.Fatal("expected MinInt64 rejection")
	}
	sigHex := strings.SplitN(sig, "v1=", 2)[1]
	dupOverflow := "t=1765900000,t=99999999999999999999,v1=" + sigHex
	if r := VerifyWebhookSignature(body, dupOverflow, secret, 1765900000, 300); r.OK || r.Reason != "missing or invalid timestamp" {
		t.Fatalf("expected duplicate overflow t rejection, got %+v", r)
	}
	rotated := "t=1765900000,v1=" + strings.Repeat("0", 64) + ",v1=" + sigHex
	if !VerifyWebhookSignature(body, rotated, secret, 1765900050, 300).OK {
		t.Fatal("expected rotated signature to verify")
	}
	expired := VerifyWebhookSignature(body, sig, secret, 1765900301, 300)
	if expired.OK || expired.Reason != "signature timestamp outside tolerance window" {
		t.Fatalf("expected expired rejection, got %+v", expired)
	}
	tampered := VerifyWebhookSignature(`{"tampered":true}`, sig, secret, 1765900010, 300)
	if tampered.OK || tampered.Reason != "signature mismatch" {
		t.Fatalf("expected mismatch rejection, got %+v", tampered)
	}
}

func TestScreenAliasConsentOrderLibraryAndDryRunDisabled(t *testing.T) {
	var capturedUA string
	var capturedBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedUA = r.Header.Get("User-Agent")
		_ = json.NewDecoder(r.Body).Decode(&capturedBody)
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"results":[{"status":"accepted"},{"status":"accepted"},{"status":"accepted"},{"status":"accepted"}]}`))
	}))
	defer server.Close()

	ctx := context.Background()
	defaultConsent := map[string]any{"scope": "analytics"}
	c, err := NewClient(Config{
		Host:           server.URL,
		WriteKey:       "key",
		Environment:    "preview",
		Build:          "sha-go123",
		DefaultConsent: defaultConsent,
		DisableTimer:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defaultConsent["scope"] = "denied"
	if _, err := c.Screen(ctx, "Home", "Store", EventOptions{
		SessionID: "sess_go_1",
		Context:   map[string]any{"library": nil},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Alias(ctx, "anon_go_1", EventOptions{UserID: "user_go_1"}); err != nil {
		t.Fatal(err)
	}
	gpcFalse := false
	if _, err := c.Consent(ctx, ConsentBlock{
		Scope:            "marketing",
		PolicyRevision:   "2026-12",
		AnalyticsStorage: "granted",
		AdStorage:        "granted",
		GPC:              &gpcFalse,
		Region:           "US",
	}, EventOptions{}); err != nil {
		t.Fatal(err)
	}
	ship := int64(500)
	orderID, err := c.TrackOrder(ctx, OrderOptions{
		OrderID:       "ord_go_1001",
		Currency:      "usd",
		Total:         "49.95",
		Coupon:        "VIP10",
		ShippingMinor: &ship,
	}, EventOptions{UserID: "user_go_1"})
	if err != nil || orderID != "purchase_ord_go_1001" {
		t.Fatalf("order: %q %v", orderID, err)
	}
	res, err := c.Flush(ctx)
	if err != nil || res.Accepted != 4 {
		t.Fatalf("flush: %+v %v", res, err)
	}
	_ = c.Close(ctx)
	if capturedUA != LibraryName+"/"+LibraryVersion {
		t.Fatalf("unexpected UA: %q", capturedUA)
	}
	events := capturedBody["events"].([]any)
	e0 := events[0].(map[string]any)
	if e0["type"] != "screen" || e0["event_name"] != "screen_view" || e0["build"] != "sha-go123" {
		t.Fatalf("unexpected screen event: %+v", e0)
	}
	if e0["consent"].(map[string]any)["scope"] != "analytics" {
		t.Fatalf("default consent mutated by caller: %+v", e0["consent"])
	}
	if e0["context"].(map[string]any)["library"].(map[string]any)["name"] != LibraryName {
		t.Fatalf("expected null library to be replaced: %+v", e0["context"])
	}
	e3 := events[3].(map[string]any)
	if e3["event_id"] != "purchase_ord_go_1001" || e3["event_name"] != "purchase" {
		t.Fatalf("unexpected order event: %+v", e3)
	}

	if _, err := NewClient(Config{DryRun: true, Build: strings.Repeat("b", 129)}); err == nil {
		t.Fatal("expected long build rejection")
	}
	if _, err := NewClient(Config{DryRun: true, DefaultConsent: map[string]any{"region": strings.Repeat("r", 17)}}); err == nil {
		t.Fatal("expected long region rejection")
	}

	dry, err := NewClient(Config{DryRun: true, DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dry.Consent(ctx, ConsentBlock{Scope: "marketing", PolicyRevision: strings.Repeat("p", 129)}, EventOptions{}); err == nil {
		t.Fatal("expected long policy_revision rejection")
	}
	tooBig := MaxSafeMinorUnits + 1
	if _, err := dry.TrackOrder(ctx, OrderOptions{OrderID: "ord_big", Currency: "JPY", ValueMinor: &tooBig}, EventOptions{}); err == nil {
		t.Fatal("expected >MaxSafeMinorUnits value_minor rejection")
	}
	if _, err := dry.Track(ctx, "dry_event", EventOptions{}); err != nil {
		t.Fatal(err)
	}
	dryRes, err := dry.Flush(ctx)
	if err != nil || dryRes.Accepted != 1 {
		t.Fatalf("dry run: %+v %v", dryRes, err)
	}
	_ = dry.Close(ctx)

	dis, err := NewClient(Config{Disabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dis.Track(ctx, "ignored_event", EventOptions{}); err != nil {
		t.Fatal(err)
	}
	disRes, err := dis.Flush(ctx)
	if err != nil || disRes.Accepted != 0 {
		t.Fatalf("disabled: %+v %v", disRes, err)
	}
	_ = dis.Close(ctx)
	if _, err := dis.Track(ctx, "after_close", EventOptions{}); err == nil {
		t.Fatal("expected closed error on disabled client")
	}
}

func TestCrossSDKWebhookMatchesSpecWhenConfigured(t *testing.T) {
	body := os.Getenv("CONNECTIONS_WEBHOOK_TEST_BODY")
	secret := os.Getenv("CONNECTIONS_WEBHOOK_TEST_SECRET")
	tsRaw := os.Getenv("CONNECTIONS_WEBHOOK_TEST_TS")
	expected := os.Getenv("CONNECTIONS_WEBHOOK_TEST_SIG")
	if body == "" || secret == "" || tsRaw == "" || expected == "" {
		t.Skip("requires cross-sdk webhook env")
	}
	ts, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	if got := SignWebhookBody(body, secret, ts); got != expected {
		t.Fatalf("signature mismatch: got %q want %q", got, expected)
	}
	verified := VerifyWebhookSignature(body, expected, secret, ts+10, DefaultWebhookToleranceSec)
	if !verified.OK || verified.TimestampSec != ts {
		t.Fatalf("verify failed: %+v", verified)
	}
}

func TestRealConnectionsLoopbackWhenConfigured(t *testing.T) {
	host := os.Getenv("CONNECTIONS_SDK_TEST_HOST")
	key := os.Getenv("CONNECTIONS_SDK_TEST_WRITE_KEY")
	if host == "" || key == "" {
		t.Skip("requires live Connections loopback harness")
	}
	ctx := context.Background()
	c, err := NewClient(Config{Host: host, WriteKey: key, DisableTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	eid1, err := c.TrackOrder(ctx, OrderOptions{OrderID: "ord_go_live_1", Currency: "usd", Total: "34.50"}, EventOptions{UserID: "user_go_live", Consent: map[string]any{"scope": "marketing"}})
	if err != nil || eid1 != "purchase_ord_go_live_1" {
		t.Fatalf("order1: %q %v", eid1, err)
	}
	eid2, err := c.TrackOrder(ctx, OrderOptions{OrderID: "ord_go_live_1", Currency: "usd", Total: "34.50"}, EventOptions{UserID: "user_go_live", Consent: map[string]any{"scope": "marketing"}})
	if err != nil || eid2 != eid1 {
		t.Fatalf("order2: %q %v", eid2, err)
	}
	if _, err := c.Screen(ctx, "Catalog", "Shop", EventOptions{Consent: map[string]any{"scope": "analytics"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Alias(ctx, "anon_go_live", EventOptions{UserID: "user_go_live", Consent: map[string]any{"scope": "analytics"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Consent(ctx, ConsentBlock{Scope: "marketing", AnalyticsStorage: "granted", AdStorage: "granted", AdUserData: "granted"}, EventOptions{}); err != nil {
		t.Fatal(err)
	}
	res, err := c.Flush(ctx)
	if err != nil || res.Accepted != 4 || res.Duplicated != 1 || res.Rejected != 0 || res.Failed != 0 {
		t.Fatalf("live flush: %+v %v", res, err)
	}
	_ = c.Close(ctx)
}
