import Foundation

public enum JSONValue: Codable, Sendable, Equatable {
  case string(String)
  case int(Int)
  case double(Double)
  case bool(Bool)
  case array([JSONValue])
  case object([String: JSONValue])
  case null

  public init(from decoder: Decoder) throws {
    let value = try decoder.singleValueContainer()
    if value.decodeNil() { self = .null }
    else if let bool = try? value.decode(Bool.self) { self = .bool(bool) }
    else if let int = try? value.decode(Int.self) { self = .int(int) }
    else if let double = try? value.decode(Double.self) { self = .double(double) }
    else if let string = try? value.decode(String.self) { self = .string(string) }
    else if let array = try? value.decode([JSONValue].self) { self = .array(array) }
    else { self = .object(try value.decode([String: JSONValue].self)) }
  }

  public func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    switch self {
    case .string(let string): try value.encode(string)
    case .int(let int): try value.encode(int)
    case .double(let double): try value.encode(double)
    case .bool(let bool): try value.encode(bool)
    case .array(let array): try value.encode(array)
    case .object(let object): try value.encode(object)
    case .null: try value.encodeNil()
    }
  }
}
