// Package connections provides a bounded in-memory Connections batch client.
package connections

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	mathrand "math/rand"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxBatchBytes = 480 * 1024

type Config struct {
	Host, WriteKey                              string
	MaxQueueSize, MaxBatchSize, MaxRetries      int
	FlushInterval, Timeout, RetryBase, RetryMax time.Duration
	DisableTimer, DisableRetries                bool
}
type EventOptions struct {
	IdempotencyKey      string
	Properties          map[string]any
	Traits              map[string]any
	UserID, AnonymousID string
	Consent             map[string]any
}
type FlushResult struct{ Accepted, Duplicated, Rejected, Failed int }
type DeliveryError struct {
	Message string
	Result  FlushResult
}

func (e *DeliveryError) Error() string { return e.Message }

type Client struct {
	cfg              Config
	endpoint         string
	http             *http.Client
	mu               sync.Mutex
	queue            [][]byte
	closed           bool
	background       FlushResult
	backgroundFailed bool
	drain            chan struct{}
	stop             chan struct{}
	done             chan struct{}
	stopOnce         sync.Once
}

func NewClient(cfg Config) (*Client, error) {
	u, err := url.Parse(cfg.Host)
	if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("invalid host")
	}
	if u.Scheme == "http" {
		ip := net.ParseIP(u.Hostname())
		if u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return nil, errors.New("plaintext HTTP requires a loopback host")
		}
	}
	if cfg.WriteKey == "" {
		return nil, errors.New("write key required")
	}
	if cfg.MaxRetries == 0 && !cfg.DisableRetries {
		cfg.MaxRetries = 3
	}
	if cfg.DisableRetries {
		cfg.MaxRetries = 0
	}
	if cfg.MaxBatchSize == 0 {
		cfg.MaxBatchSize = 20
	}
	if cfg.MaxQueueSize == 0 {
		cfg.MaxQueueSize = 1000
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 10 * time.Second
	}
	if cfg.FlushInterval == 0 {
		cfg.FlushInterval = 5 * time.Second
	}
	if cfg.RetryBase == 0 {
		cfg.RetryBase = 250 * time.Millisecond
	}
	if cfg.RetryMax == 0 {
		cfg.RetryMax = 10 * time.Second
	}
	if cfg.MaxBatchSize < 1 || cfg.MaxBatchSize > 100 || cfg.MaxQueueSize < cfg.MaxBatchSize || cfg.MaxRetries < 0 || cfg.MaxRetries > 10 || cfg.Timeout < 0 || cfg.FlushInterval < 0 || cfg.RetryBase < 0 || cfg.RetryMax < cfg.RetryBase {
		return nil, errors.New("invalid configuration")
	}
	c := &Client{cfg: cfg, endpoint: strings.TrimRight(cfg.Host, "/") + "/v1/batch", http: &http.Client{Timeout: cfg.Timeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, drain: make(chan struct{}, 1), stop: make(chan struct{}), done: make(chan struct{})}
	c.drain <- struct{}{}
	if cfg.DisableTimer {
		close(c.done)
	} else {
		go c.worker()
	}
	return c, nil
}
func (c *Client) worker() {
	defer close(c.done)
	ticker := time.NewTicker(c.cfg.FlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-ticker.C:
			_, _ = c.flush(context.Background(), true)
		}
	}
}
func add(a *FlushResult, b FlushResult) {
	a.Accepted += b.Accepted
	a.Duplicated += b.Duplicated
	a.Rejected += b.Rejected
	a.Failed += b.Failed
}
func (c *Client) enqueue(ctx context.Context, kind, name string, opts EventOptions) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if name == "" {
		return "", errors.New("event name required")
	}
	key := opts.IdempotencyKey
	if key == "" {
		nonce := make([]byte, 32)
		if _, err := rand.Read(nonce); err != nil {
			return "", err
		}
		key = hex.EncodeToString(nonce)
	}
	hash := sha256.Sum256([]byte(key))
	id := hex.EncodeToString(hash[:])
	event := map[string]any{"protocol_version": "archway.event.v1", "event_id": id, "type": kind, "event_name": name, "source": "server", "occurred_at": time.Now().UTC().Format(time.RFC3339Nano), "properties": opts.Properties}
	if opts.Properties == nil {
		event["properties"] = map[string]any{}
	}
	identity := map[string]string{}
	if opts.UserID != "" {
		identity["user_id"] = opts.UserID
	}
	if opts.AnonymousID != "" {
		identity["instance_id"] = opts.AnonymousID
	}
	if len(identity) > 0 {
		event["identity"] = identity
	}
	if opts.Traits != nil {
		event["traits"] = opts.Traits
	}
	if opts.Consent != nil {
		event["consent"] = opts.Consent
	}
	data, err := json.Marshal(event)
	if err != nil {
		return "", err
	}
	if len(data)+14 > maxBatchBytes {
		return "", errors.New("event exceeds batch size limit")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if c.closed {
		return "", errors.New("client closed")
	}
	if len(c.queue) >= c.cfg.MaxQueueSize {
		return "", errors.New("queue full")
	}
	c.queue = append(c.queue, data)
	return id, nil
}
func (c *Client) Track(ctx context.Context, name string, o EventOptions) (string, error) {
	return c.enqueue(ctx, "track", name, o)
}
func (c *Client) Identify(ctx context.Context, o EventOptions) (string, error) {
	return c.enqueue(ctx, "identify", "identify", o)
}
func (c *Client) Page(ctx context.Context, o EventOptions) (string, error) {
	return c.enqueue(ctx, "page", "page_view", o)
}
func (c *Client) Group(ctx context.Context, groupID string, o EventOptions) (string, error) {
	if groupID == "" {
		return "", errors.New("group ID required")
	}
	props := make(map[string]any, len(o.Properties)+1)
	for k, v := range o.Properties {
		props[k] = v
	}
	props["group_id"] = groupID
	o.Properties = props
	return c.enqueue(ctx, "group", "group", o)
}
func (c *Client) Flush(ctx context.Context) (FlushResult, error) {
	return c.flush(ctx, false)
}
func (c *Client) flush(ctx context.Context, background bool) (FlushResult, error) {
	var total FlushResult
	select {
	case <-ctx.Done():
		return total, ctx.Err()
	case <-c.drain:
	}
	defer func() { c.drain <- struct{}{} }()
	c.mu.Lock()
	remaining := len(c.queue)
	failed := false
	if !background && c.backgroundFailed {
		total = c.background
		c.background = FlushResult{}
		c.backgroundFailed = false
		failed = true
	}
	c.mu.Unlock()
	for remaining > 0 {
		if err := ctx.Err(); err != nil {
			if failed {
				c.mu.Lock()
				add(&c.background, total)
				c.backgroundFailed = true
				c.mu.Unlock()
			}
			return total, err
		}
		c.mu.Lock()
		n, size := 0, 13
		for n < remaining && n < c.cfg.MaxBatchSize && size+len(c.queue[n])+1 <= maxBatchBytes {
			size += len(c.queue[n]) + 1
			n++
		}
		batch := append([][]byte(nil), c.queue[:n]...)
		clear(c.queue[:n])
		c.queue = c.queue[n:]
		remaining -= n
		c.mu.Unlock()
		result, err := c.send(ctx, batch)
		add(&total, result)
		if err != nil {
			failed = true
		}
	}
	if failed {
		if background {
			c.mu.Lock()
			add(&c.background, total)
			c.backgroundFailed = true
			c.mu.Unlock()
		}
		return total, &DeliveryError{"batch delivery failed", total}
	}
	return total, nil
}
func (c *Client) send(ctx context.Context, events [][]byte) (FlushResult, error) {
	body := append([]byte(`{"events":[`), bytes.Join(events, []byte(","))...)
	body = append(body, ']', '}')
	failed := FlushResult{Failed: len(events)}
	for attempt := 0; attempt <= c.cfg.MaxRetries; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
		if err != nil {
			return failed, errors.New("invalid request")
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+c.cfg.WriteKey)
		res, err := c.http.Do(req)
		var retryAfter string
		retry := false
		if err != nil {
			retry = true
		} else {
			retryAfter = res.Header.Get("Retry-After")
			raw, readErr := io.ReadAll(io.LimitReader(res.Body, 1024*1024+1))
			res.Body.Close()
			if (res.StatusCode >= 200 && res.StatusCode < 300) || res.StatusCode == 400 {
				if readErr != nil || len(raw) > 1024*1024 {
					return failed, errors.New("incomplete response")
				}
				var parsed struct {
					Results  json.RawMessage `json:"results"`
					Accepted *int            `json:"accepted"`
					Rejected *int            `json:"rejected"`
				}
				if json.Unmarshal(raw, &parsed) != nil {
					return failed, errors.New("invalid batch response")
				}
				result := FlushResult{}
				if parsed.Results != nil {
					var items []struct {
						Status string          `json:"status"`
						ID     json.RawMessage `json:"event_id"`
					}
					if string(parsed.Results) == "null" || json.Unmarshal(parsed.Results, &items) != nil || len(items) != len(events) {
						return failed, errors.New("incomplete batch response")
					}
					ids := make(map[string]int)
					hasIDs := false
					for _, item := range items {
						if item.ID != nil {
							hasIDs = true
						}
					}
					if hasIDs {
						for _, event := range events {
							var e struct {
								ID string `json:"event_id"`
							}
							if json.Unmarshal(event, &e) != nil || e.ID == "" {
								return failed, errors.New("invalid batch event")
							}
							ids[e.ID]++
						}
					}
					hasRejection := false
					for _, item := range items {
						if hasIDs {
							var id string
							if item.ID == nil || json.Unmarshal(item.ID, &id) != nil || id == "" || ids[id] == 0 {
								return failed, errors.New("receipt IDs mismatch")
							}
							ids[id]--
						}
						switch item.Status {
						case "accepted":
							result.Accepted++
						case "duplicate":
							result.Duplicated++
						case "rejected":
							hasRejection = true
							result.Rejected++
						case "dropped_contract", "dropped_guardrail", "quarantined_contract":
							result.Rejected++
						default:
							return failed, errors.New("incomplete batch response")
						}
					}
					if res.StatusCode == http.StatusBadRequest && (!hasRejection || result.Accepted > 0 || result.Duplicated > 0) {
						return failed, errors.New("invalid HTTP 400 receipt")
					}
				} else if parsed.Accepted != nil && res.StatusCode != 400 {
					result.Accepted = *parsed.Accepted
					if parsed.Rejected != nil {
						result.Rejected = *parsed.Rejected
					}
					if result.Accepted < 0 || result.Rejected < 0 || result.Accepted+result.Rejected != len(events) {
						return failed, errors.New("incomplete batch response")
					}
				} else {
					return failed, errors.New("incomplete batch response")
				}
				if result.Rejected > 0 {
					return result, errors.New("batch partially rejected")
				}
				return result, nil
			}
			retry = res.StatusCode == 408 || res.StatusCode == 425 || res.StatusCode == 429 || res.StatusCode >= 500
			if !retry || attempt == c.cfg.MaxRetries {
				return failed, fmt.Errorf("HTTP %d", res.StatusCode)
			}
		}
		if !retry || attempt == c.cfg.MaxRetries || ctx.Err() != nil {
			return failed, errors.New("batch delivery failed")
		}
		delay := time.Duration(math.Min(float64(c.cfg.RetryMax), float64(c.cfg.RetryBase)*math.Pow(2, float64(attempt))) * (0.5 + mathrand.Float64()*0.5))
		if retryAfter != "" {
			if seconds, err := strconv.ParseFloat(retryAfter, 64); err == nil && seconds >= 0 && !math.IsInf(seconds, 0) && !math.IsNaN(seconds) {
				if seconds*float64(time.Second) > float64(c.cfg.RetryMax) {
					return failed, errors.New("retry delay exceeds budget")
				}
				delay = time.Duration(seconds * float64(time.Second))
			} else if date, err := http.ParseTime(retryAfter); err == nil {
				delay = time.Until(date)
				if delay < 0 {
					delay = 0
				}
				if delay > c.cfg.RetryMax {
					return failed, errors.New("retry delay exceeds budget")
				}
			}
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return failed, errors.New("batch cancelled")
		case <-timer.C:
		}
	}
	return failed, errors.New("batch delivery failed")
}
func (c *Client) Close(ctx context.Context) error {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	c.stopOnce.Do(func() { close(c.stop) })
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
	}
	_, err := c.Flush(ctx)
	return err
}
