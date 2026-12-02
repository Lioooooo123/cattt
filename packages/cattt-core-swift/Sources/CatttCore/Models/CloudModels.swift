import Foundation

public enum CloudError: String, Error, Codable {
  case unauthorized, forbidden, conflict, capacity, invalid, model_error, byok_unauthorized,
    byok_quota_exceeded, model_rate_limited, unsyncedChanges, unavailable
  case server = "internal"
  public var localizedMessage: String {
    switch self {
    case .unauthorized: return "登录状态已失效，请重新登录。"
    case .forbidden: return "当前账号还没有加入小院，或无权访问该内容。"
    case .conflict: return "当前操作有冲突，请刷新后重试。"
    case .capacity: return "这个小院已经满员（最多 2 位成员）。"
    case .invalid: return "输入内容或格式有误，请检查后重试。"
    case .model_error: return "模型服务暂时没有回应，请稍后再试。"
    case .byok_unauthorized: return "模型密钥无效或已过期，请在模型设置里检查。"
    case .byok_quota_exceeded: return "模型服务额度已用尽，请检查服务商账单或额度。"
    case .model_rate_limited: return "模型请求过于频繁，请稍等片刻再试。"
    case .unsyncedChanges: return "还有未同步的消息或日记，联网后可重试，或确认放弃本地草稿。"
    case .unavailable: return "云端服务暂时繁忙，请几秒后再试。"
    case .server: return "云端服务开小差了，请稍后重试。"
    }
  }
}
public struct HealthStatus: Codable, Equatable {
  public let ok: Bool, service: String
}
public enum CloudEndpointKey {
  /// Produces a canonical service identifier shared by Keychain and SQLite isolation.
  /// Strips query/fragment/trailing slashes and normalizes scheme, host, and default ports.
  public static func canonical(_ url: URL) -> String {
    guard var c = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
      return url.absoluteString
    }
    let scheme = (c.scheme ?? "https").lowercased()
    let host = (c.host ?? "localhost").lowercased()
    var port = c.port
    if (scheme == "http" && port == 80) || (scheme == "https" && port == 443) { port = nil }
    var path = c.percentEncodedPath
    while path.hasSuffix("/") && path.count > 1 { path.removeLast() }
    if path == "/" { path = "" }
    c.scheme = scheme
    c.host = host
    c.port = port
    c.percentEncodedPath = path
    c.query = nil
    c.fragment = nil
    return c.string ?? "\(scheme)://\(host)"
  }
  public static func fileSlug(for url: URL) -> String {
    let key = canonical(url)
    var hash: UInt64 = 14_695_981_039_346_656_037
    for byte in key.utf8 {
      hash ^= UInt64(byte)
      hash &*= 1_099_511_628_211
    }
    let host = (URLComponents(url: url, resolvingAgainstBaseURL: true)?.host ?? "local")
      .lowercased()
      .map { $0.isLetter || $0.isNumber || $0 == "-" ? $0 : "_" }
    return "\(String(host))-\(String(hash, radix: 16))"
  }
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
public struct RecordID: Codable {
  public let id: String
  public let diary: Row?
  public init(id: String, diary: Row? = nil) {
    self.id = id
    self.diary = diary
  }
}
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
