import Foundation

public enum CloudError: String, Error, Codable {
  case unauthorized, forbidden, conflict, capacity, invalid, model_error, byok_unauthorized,
    byok_quota_exceeded, model_rate_limited, unsyncedChanges
  case server = "internal"
}
public enum ByokProviderPreset: String, Codable, CaseIterable {
  case deepseek, openrouter, openai, gemini, custom
}
public enum YardDestination: String, Codable, CaseIterable {
  case house, tree, bed, grass, pond, fence
}
public enum Weather: String, Codable { case sunny, cloudy, rain }
public enum Scene: String, Codable { case yard, chat, away }
public struct YardIntent: Codable {
  public struct Seat: Codable { public let memberId: String, since: Int }
  public let action: String, since: Int, location: YardDestination, activity: String, mood: String
  public let waterLevel: Double, companionSeat: Seat?, weather: Weather
}
public struct YardState: Codable { public let intent: YardIntent, members: [String] }
public struct PresenceMember: Codable {
  public let memberId: String, deviceId: String, scene: Scene
}
public struct SyncEvent: Codable {
  public let seq: Int, entity_type: String, entity_id: String, op: String, payload_json: String
}
public struct Bootstrap: Codable {
  public let latestSeq: Int, members, conversations, diaries, catDiaries, soul: [Row],
    snapshots: [RealtimeEvent]
}
public struct TicketSummary: Codable {
  public let id, kind, status, target_conversation_id: String
  public let due_at: Int?, question, content: String?
}
public struct UsageSummary: Codable {
  public struct Entry: Codable {
    public let date_key, category: String, prompt_tokens, completion_tokens: Int
  }
  public let rows: [Entry], remainingBackgroundTokens: Int
}
public struct ByokView: Codable {
  public let provider, baseUrl, smartModel, fastModel, keyMask, ownerMemberId: String
  public let dailyBgTokenLimit, updatedAt: Int, verifiedAt: Int?
}
public struct Mask: Codable { public let keyMask: String, verified: Bool }
public struct Tokens: Codable, Equatable {
  public let accessToken, refreshToken: String, userId: String?
}
public struct Household: Codable { public let householdId: String }
public struct Invite: Codable { public let code: String }
public struct RecordID: Codable { public let id: String }
public struct TicketCreated: Codable { public let id, runId: String }
public struct SentMessage: Codable {
  public let userMessage, assistantMessage: Row, turnId: String, seq: Int, duplicate: Bool
}
public struct OK: Codable { public let ok: Bool }
public struct RealtimeEvent: Codable {
  public let type: String, turnId, messageId, conversationId, content, delta: String?, offset: Int?
  public let error: CloudError?, intent: YardIntent?, members: [PresenceMember]?, id: String?
}

// SQLite projections include nullable fields and vary by entity and visibility.
public typealias Row = [String: JSONValue]
public enum JSONValue: Codable, Equatable {
  case string(String)
  case int(Int)
  case number(Double)
  case bool(Bool)
  case null
  case array([JSONValue])
  case object(Row)
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let v = try? c.decode(String.self) {
      self = .string(v)
    } else if let v = try? c.decode(Bool.self) {
      self = .bool(v)
    } else if let v = try? c.decode(Int.self) {
      self = .int(v)
    } else if let v = try? c.decode(Double.self) {
      self = .number(v)
    } else if let v = try? c.decode(Row.self) {
      self = .object(v)
    } else {
      self = .array(try c.decode([JSONValue].self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .string(let v): try c.encode(v)
    case .int(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .bool(let v): try c.encode(v)
    case .null: try c.encodeNil()
    case .array(let v): try c.encode(v)
    case .object(let v): try c.encode(v)
    }
  }
}
