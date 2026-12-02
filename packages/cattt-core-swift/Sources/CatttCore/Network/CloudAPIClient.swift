import Foundation

public enum YardAction {
  case pet, pourWater
  case setWeather(Weather)
  case inviteSeat(YardDestination)
  var body: Row {
    switch self {
    case .pet: return ["type": .string("pet")]
    case .pourWater: return ["type": .string("pour_water")]
    case .setWeather(let v):
      return ["type": .string("set_weather"), "weather": .string(v.rawValue)]
    case .inviteSeat(let v):
      return ["type": .string("invite_seat"), "location": .string(v.rawValue)]
    }
  }
}

public struct MemberSettings: Decodable { public let allowProactive: Bool }

public struct CloudAPIClient {
  public let auth: AuthClient
  public init(auth: AuthClient) { self.auth = auth }

  func call<T: Decodable>(
    _ method: String, _ path: String, _ body: Row? = nil, query: [URLQueryItem] = []
  ) async throws -> T {
    let transport = auth.transport
    let prior = try await auth.current()
    var request = try transport.request(method, path, body, query: query, token: prior.accessToken)
    if path == "yard/action" { request.setValue(UUID().uuidString, forHTTPHeaderField: "Idempotency-Key") }
    do {
      return try await transport.send(request)
    } catch let e as HTTPFailure {
      guard e.status == 401 else { throw e.code }
      let next = try await auth.refresh(rejected: prior)
      request.setValue("Bearer " + next.accessToken, forHTTPHeaderField: "Authorization")
      do { return try await transport.send(request) } catch let second as HTTPFailure {
        throw second.code
      }
    }
  }
  private func component(_ id: String) throws -> String {
    guard !id.isEmpty, id != ".", id != "..", !id.contains("/") else { throw CloudError.invalid }
    return id
  }
  public func health() async throws -> HealthStatus {
    do { return try await auth.transport.send(auth.transport.rawRequest("GET", "healthz")) } catch
      let e as HTTPFailure
    {
      throw e.code
    }
  }
  public func createHousehold() async throws -> Household { try await call("POST", "households") }
  public func invite() async throws -> Invite { try await call("POST", "households/invites") }
  public func join(code: String) async throws -> Household {
    try await call("POST", "households/join", ["code": .string(code)])
  }
  public func exportPersonal() async throws -> Row { try await call("POST", "households/export") }
  public func leave() async throws -> OK { try await call("POST", "households/leave") }
  public func bootstrap() async throws -> Bootstrap { try await call("GET", "bootstrap") }
  public func sync(after seq: Int) async throws -> [SyncEvent] {
    try await call("GET", "sync", query: [.init(name: "after_seq", value: String(seq))])
  }
  public func messages(in id: String, limit: Int = 50, before: String? = nil) async throws -> [Row] {
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let before, !before.isEmpty { query.append(.init(name: "before", value: before)) }
    return try await call("GET", "conversations/\(component(id))/messages", query: query)
  }
  public func send(in id: String, content: String, clientOpId: String) async throws -> SentMessage {
    try await call(
      "POST", "conversations/\(component(id))/messages",
      ["content": .string(content), "client_op_id": .string(clientOpId)])
  }
  public func cancelTurn(_ id: String) async throws -> OK {
    try await call("POST", "turns/\(component(id))/cancel")
  }
  public func saveDiary(
    id: String?, date: String, content: String, catAllowed: Bool, clientOpId: String
  ) async throws -> RecordID {
    var body: Row = [
      "date": .string(date), "content": .string(content), "catAllowed": .bool(catAllowed),
      "clientOpId": .string(clientOpId),
    ]
    body["id"] = id.map(JSONValue.string)
    return try await call("PUT", "diaries", body)
  }
  public func editMemory(_ id: String, content: String, searchTerms: String? = nil) async throws
    -> OK
  {
    var body: Row = ["content": .string(content)]
    body["searchTerms"] = searchTerms.map(JSONValue.string)
    return try await call("PATCH", "memories/\(component(id))", body)
  }
  public func deleteMemory(_ id: String) async throws -> OK {
    try await call("DELETE", "memories/\(component(id))")
  }
  public func createTicket(
    kind: String, target: String, content: String, dueAt: Int? = nil, sources: [Row] = []
  ) async throws -> TicketCreated {
    var body: Row = [
      "kind": .string(kind), "target": .string(target), "content": .string(content),
      "sources": .array(sources.map(JSONValue.object)),
    ]
    body["dueAt"] = dueAt.map(JSONValue.int)
    return try await call("POST", "tickets", body)
  }
  public func tickets() async throws -> [TicketSummary] { try await call("GET", "tickets") }
  public func supplement(_ id: String, content: String) async throws -> OK {
    try await call("POST", "tickets/\(component(id))/supplement", ["content": .string(content)])
  }
  public func cancelTicket(_ id: String) async throws -> OK {
    try await call("POST", "tickets/\(component(id))/cancel")
  }
  public func settings() async throws -> MemberSettings { try await call("GET", "settings") }
  public func setProactive(_ enabled: Bool) async throws -> MemberSettings {
    try await call("PUT", "settings", ["allowProactive": .bool(enabled)])
  }
  public func byok() async throws -> ByokView? { try await call("GET", "byok") }
  public func configure(
    provider: ByokProviderPreset, key: String, verify: Bool, baseUrl: String? = nil,
    smart: String? = nil, fast: String? = nil, dailyBgTokenLimit: Int? = nil
  ) async throws -> Mask {
    var body: Row = [
      "provider": .string(provider.rawValue), "key": .string(key), "verify": .bool(verify),
    ]
    body["baseUrl"] = baseUrl.map(JSONValue.string)
    body["smart"] = smart.map(JSONValue.string)
    body["fast"] = fast.map(JSONValue.string)
    body["dailyBgTokenLimit"] = dailyBgTokenLimit.map(JSONValue.int)
    return try await call("PUT", "byok", body)
  }
  public func usage(days: Int = 30) async throws -> UsageSummary {
    try await call("GET", "usage", query: [.init(name: "days", value: String(days))])
  }
  public func yard() async throws -> YardState { try await call("GET", "yard") }
  public func act(_ action: YardAction) async throws -> YardIntent {
    try await call("POST", "yard/action", action.body)
  }
  public func registerPush(token: String, environment: String, platform: String) async throws -> OK
  {
    try await call(
      "PUT", "devices/push-token",
      [
        "apnsToken": .string(token), "environment": .string(environment),
        "platform": .string(platform),
      ])
  }
  public func unregisterPush() async throws -> OK { try await call("DELETE", "devices/push-token") }
}
