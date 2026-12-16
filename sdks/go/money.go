package connections

import (
	"fmt"
	"math/big"
	"strings"
)

const MaxSafeMinorUnits int64 = 9007199254740991

var zeroDecimalCurrencies = map[string]struct{}{
	"BIF": {}, "CLP": {}, "DJF": {}, "GNF": {}, "ISK": {}, "JPY": {}, "KMF": {},
	"KRW": {}, "PYG": {}, "RWF": {}, "UGX": {}, "UYI": {}, "VND": {}, "VUV": {},
	"XAF": {}, "XOF": {}, "XPF": {},
}

var threeDecimalCurrencies = map[string]struct{}{
	"BHD": {}, "IQD": {}, "JOD": {}, "KWD": {}, "LYD": {}, "OMR": {}, "TND": {},
}

func CurrencyExponent(currency string) int {
	upper := strings.ToUpper(strings.TrimSpace(currency))
	if _, ok := zeroDecimalCurrencies[upper]; ok {
		return 0
	}
	if _, ok := threeDecimalCurrencies[upper]; ok {
		return 3
	}
	return 2
}

func ToMinor(amount, currency string) (int64, bool) {
	trimmed := strings.TrimSpace(amount)
	if trimmed == "" {
		return 0, false
	}
	negative := false
	if strings.HasPrefix(trimmed, "-") {
		negative = true
		trimmed = trimmed[1:]
	}
	whole := trimmed
	frac := ""
	if dot := strings.IndexByte(trimmed, '.'); dot >= 0 {
		whole = trimmed[:dot]
		frac = trimmed[dot+1:]
		if frac == "" || strings.ContainsRune(frac, '.') {
			return 0, false
		}
	}
	if whole == "" || !allDigits(whole) || !allDigits(frac) {
		return 0, false
	}
	exp := CurrencyExponent(currency)
	trimmedWhole := strings.TrimLeft(whole, "0")
	if trimmedWhole == "" {
		trimmedWhole = "0"
	}
	if trimmedWhole != "0" && len(trimmedWhole)+exp > 17 {
		return 0, false
	}
	var b strings.Builder
	b.Grow(len(trimmedWhole) + exp)
	b.WriteString(trimmedWhole)
	if len(frac) >= exp {
		b.WriteString(frac[:exp])
	} else {
		b.WriteString(frac)
		b.WriteString(strings.Repeat("0", exp-len(frac)))
	}
	val, ok := new(big.Int).SetString(b.String(), 10)
	if !ok {
		return 0, false
	}
	if len(frac) > exp && frac[exp] >= '5' {
		val.Add(val, big.NewInt(1))
	}
	if !val.IsInt64() {
		return 0, false
	}
	magnitude := val.Int64()
	if magnitude > MaxSafeMinorUnits {
		return 0, false
	}
	if magnitude == 0 {
		return 0, true
	}
	if negative {
		return -magnitude, true
	}
	return magnitude, true
}

func ToMajor(minor int64, currency string) string {
	exp := CurrencyExponent(currency)
	if exp == 0 {
		return fmt.Sprintf("%d", minor)
	}
	val := big.NewInt(minor)
	negative := val.Sign() < 0
	if negative {
		val.Abs(val)
	}
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exp)), nil)
	whole, frac := new(big.Int).QuoRem(val, scale, new(big.Int))
	sign := ""
	if negative {
		sign = "-"
	}
	return fmt.Sprintf("%s%s.%0*s", sign, whole.String(), exp, frac.String())
}

func allDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
