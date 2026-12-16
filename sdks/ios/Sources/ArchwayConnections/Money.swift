import Foundation

public let maxSafeMinorUnits: Int64 = 9_007_199_254_740_991

private let zeroDecimalCurrencies: Set<String> = [
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG",
  "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]

private let threeDecimalCurrencies: Set<String> = [
  "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
]

public func currencyExponent(_ currency: String) -> Int {
  let upper = currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
  if zeroDecimalCurrencies.contains(upper) { return 0 }
  if threeDecimalCurrencies.contains(upper) { return 3 }
  return 2
}

public func toMinor(_ amount: String, currency: String) -> Int64? {
  let trimmed = amount.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else { return nil }
  var negative = false
  var body = Substring(trimmed)
  if body.first == "-" {
    negative = true
    body = body.dropFirst()
  }
  guard !body.isEmpty else { return nil }
  let wholePart: Substring
  let fracPart: Substring
  if let dot = body.firstIndex(of: ".") {
    wholePart = body[..<dot]
    fracPart = body[body.index(after: dot)...]
    guard !fracPart.isEmpty, !fracPart.contains(".") else { return nil }
  } else {
    wholePart = body
    fracPart = ""
  }
  guard !wholePart.isEmpty,
    wholePart.utf8.allSatisfy({ (48...57).contains($0) }),
    fracPart.utf8.allSatisfy({ (48...57).contains($0) })
  else { return nil }

  let exp = currencyExponent(currency)
  let trimmedWhole = wholePart.drop(while: { $0 == "0" })
  let effectiveWhole = trimmedWhole.isEmpty ? Substring("0") : trimmedWhole
  if effectiveWhole != "0" && effectiveWhole.count + exp > 17 {
    return nil
  }

  var magnitude: UInt64 = 0
  for byte in effectiveWhole.utf8 {
    magnitude = magnitude * 10 + UInt64(byte - 48)
  }
  let fracBytes = Array(fracPart.utf8)
  for i in 0..<exp {
    let digit: UInt64 = i < fracBytes.count ? UInt64(fracBytes[i] - 48) : 0
    magnitude = magnitude * 10 + digit
  }
  if fracBytes.count > exp && fracBytes[exp] >= 53 {
    magnitude += 1
  }
  guard magnitude <= UInt64(maxSafeMinorUnits) else { return nil }
  if magnitude == 0 { return 0 }
  return negative ? -Int64(magnitude) : Int64(magnitude)
}

public func toMajor(_ minor: Int64, currency: String) -> String {
  let exp = currencyExponent(currency)
  if exp == 0 { return String(minor) }
  let negative = minor < 0
  let magnitude: UInt64 = minor == Int64.min ? (UInt64(Int64.max) + 1) : UInt64(abs(minor))
  var scale: UInt64 = 1
  for _ in 0..<exp { scale *= 10 }
  let whole = magnitude / scale
  let frac = magnitude % scale
  let fracStr = String(frac)
  let paddedFrac = String(repeating: "0", count: max(0, exp - fracStr.count)) + fracStr
  return "\(negative ? "-" : "")\(whole).\(paddedFrac)"
}
