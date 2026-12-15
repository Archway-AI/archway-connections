package connections

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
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
