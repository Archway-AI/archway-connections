package com.archwayai.connections

import java.math.BigInteger

const val MAX_SAFE_MINOR_UNITS: Long = 9_007_199_254_740_991L

object Money {
    private val zeroDecimalCurrencies = setOf(
        "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG",
        "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
    )
    private val threeDecimalCurrencies = setOf("BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND")
    private val maxSafeBigInt = BigInteger.valueOf(MAX_SAFE_MINOR_UNITS)

    fun currencyExponent(currency: String): Int {
        val upper = currency.trim().uppercase()
        if (upper in zeroDecimalCurrencies) return 0
        if (upper in threeDecimalCurrencies) return 3
        return 2
    }

    fun toMinor(amount: String, currency: String): Long? {
        val trimmed = amount.trim()
        if (trimmed.isEmpty()) return null
        val negative = trimmed.startsWith("-")
        val body = if (negative) trimmed.substring(1) else trimmed
        if (body.isEmpty()) return null
        val dot = body.indexOf('.')
        val whole: String
        val frac: String
        if (dot >= 0) {
            whole = body.substring(0, dot)
            frac = body.substring(dot + 1)
            if (frac.isEmpty() || frac.contains('.')) return null
        } else {
            whole = body
            frac = ""
        }
        if (whole.isEmpty() || !allAsciiDigits(whole) || !allAsciiDigits(frac)) return null
        val exp = currencyExponent(currency)
        val trimmedWhole = whole.trimStart('0').ifEmpty { "0" }
        if (trimmedWhole != "0" && trimmedWhole.length + exp > 17) return null
        val paddedFrac = if (frac.length >= exp) {
            frac.substring(0, exp)
        } else {
            frac + "0".repeat(exp - frac.length)
        }
        var magnitude = BigInteger(trimmedWhole + paddedFrac)
        if (frac.length > exp && frac[exp] >= '5') {
            magnitude = magnitude.add(BigInteger.ONE)
        }
        if (magnitude > maxSafeBigInt) return null
        if (magnitude == BigInteger.ZERO) return 0L
        val value = magnitude.toLong()
        return if (negative) -value else value
    }

    fun toMajor(minor: Long, currency: String): String {
        val exp = currencyExponent(currency)
        if (exp == 0) return minor.toString()
        val valBig = BigInteger.valueOf(minor)
        val negative = valBig.signum() < 0
        val absBig = valBig.abs()
        val scale = BigInteger.TEN.pow(exp)
        val parts = absBig.divideAndRemainder(scale)
        val frac = parts[1].toString().padStart(exp, '0')
        val sign = if (negative) "-" else ""
        return "$sign${parts[0]}.$frac"
    }

    private fun allAsciiDigits(s: String): Boolean {
        for (c in s) {
            if (c < '0' || c > '9') return false
        }
        return true
    }
}
