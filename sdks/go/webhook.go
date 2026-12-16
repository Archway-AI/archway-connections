package connections

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
)

const (
	DefaultWebhookToleranceSec int64 = 300
	maxSafeTimestampSec        int64 = MaxSafeMinorUnits
)

type WebhookVerifyResult struct {
	OK           bool
	TimestampSec int64
	Reason       string
}

func SignWebhookBody(rawBody, secret string, timestampSec int64) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(timestampSec, 10)))
	mac.Write([]byte("."))
	mac.Write([]byte(rawBody))
	return fmt.Sprintf("t=%d,v1=%s", timestampSec, hex.EncodeToString(mac.Sum(nil)))
}

func VerifyWebhookSignature(rawBody, signatureHeader, secret string, nowSec, toleranceSec int64) WebhookVerifyResult {
	if signatureHeader == "" {
		return WebhookVerifyResult{OK: false, Reason: "missing signature header"}
	}
	if secret == "" {
		return WebhookVerifyResult{OK: false, Reason: "missing signing secret"}
	}
	if toleranceSec < 0 {
		return WebhookVerifyResult{OK: false, Reason: "invalid tolerance"}
	}
	var timestampSec int64
	hasTimestamp := false
	var sigs [][]byte
	for _, part := range strings.Split(signatureHeader, ",") {
		eq := strings.IndexByte(part, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(part[:eq])
		val := strings.TrimSpace(part[eq+1:])
		if key == "t" {
			hasTimestamp = false
			if val != "" && allDigits(val) {
				if parsed, err := strconv.ParseInt(val, 10, 64); err == nil && parsed <= maxSafeTimestampSec {
					timestampSec = parsed
					hasTimestamp = true
				}
			}
		} else if key == "v1" && len(val) == 64 {
			if decoded, err := hex.DecodeString(val); err == nil && len(decoded) == 32 {
				sigs = append(sigs, decoded)
			}
		}
	}
	if !hasTimestamp {
		return WebhookVerifyResult{OK: false, Reason: "missing or invalid timestamp"}
	}
	if len(sigs) == 0 {
		return WebhookVerifyResult{OK: false, Reason: "missing v1 signature"}
	}
	var diff uint64
	if nowSec >= timestampSec {
		diff = uint64(nowSec) - uint64(timestampSec)
	} else {
		diff = uint64(timestampSec) - uint64(nowSec)
	}
	if diff > uint64(toleranceSec) {
		return WebhookVerifyResult{OK: false, Reason: "signature timestamp outside tolerance window"}
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(timestampSec, 10)))
	mac.Write([]byte("."))
	mac.Write([]byte(rawBody))
	expected := mac.Sum(nil)
	matched := false
	for _, candidate := range sigs {
		if hmac.Equal(candidate, expected) {
			matched = true
		}
	}
	if matched {
		return WebhookVerifyResult{OK: true, TimestampSec: timestampSec}
	}
	return WebhookVerifyResult{OK: false, Reason: "signature mismatch"}
}
