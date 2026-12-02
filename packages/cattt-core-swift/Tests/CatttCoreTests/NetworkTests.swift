import XCTest

@testable import CatttCore

private func requestData(_ request: URLRequest) throws -> Data {
  if let data = request.httpBody { return data }
  let stream = try XCTUnwrap(request.httpBodyStream)
  stream.open()
  defer { stream.close() }
  var data = Data()
  var buffer = [UInt8](repeating: 0, count: 1024)
  while true {
    let count = stream.read(&buffer, maxLength: buffer.count)
    guard count >= 0 else { throw URLError(.cannotDecodeContentData) }
    if count == 0 { return data }
    data.append(contentsOf: buffer.prefix(count))
  }
}

private final class MockHTTP: URLProtocol {
  static var route: (URLRequest) throws -> (Int, String) = { _ in throw CloudError.invalid }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  static var gate: ((MockHTTP) -> Bool)?
  override func startLoading() {
    if Self.gate?(self) == true { return }
    respond()
  }
  func respond() {
    do {
      let (status, json) = try Self.route(request)
      let response = HTTPURLResponse(
        url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: Data(json.utf8))
      client?.urlProtocolDidFinishLoading(self)
    } catch { client?.urlProtocol(self, didFailWithError: error) }
  }
  override func stopLoading() {}
}

final class NetworkTests: XCTestCase {
  private var api: CloudAPIClient!
  private let yard =
    #"{"since":1,"action":"watch","location":"bed","activity":"sit","mood":"calm","waterLevel":0.5,"companionSeat":{"memberId":"u","since":1},"weather":"rain"}"#
  private let sent =
    #"{"userMessage":{},"assistantMessage":{},"turnId":"t","seq":1,"duplicate":false}"#
  private let bootstrap =
    #"{"latestSeq":2,"members":[],"conversations":[],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
  override func setUp() {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "old", refreshToken: "refresh", userId: "u"))
    api = CloudAPIClient(
      auth: AuthClient(
        baseURL: URL(string: "https://cat.invalid")!, session: URLSession(configuration: config),
        tokens: tokens))
  }
  private func expect(
    _ method: String, _ path: String, _ reply: String, body: Row? = nil, authorized: Bool = true
  ) {
    MockHTTP.route = { request in
      XCTAssertEqual(request.httpMethod, method)
      XCTAssertEqual(request.url?.absoluteString, "https://cat.invalid/api/" + path)
      XCTAssertEqual(
        request.value(forHTTPHeaderField: "Authorization"), authorized ? "Bearer old" : nil)
      if let body {
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(try JSONDecoder().decode(Row.self, from: requestData(request)), body)
      }
      return (200, reply)
    }
  }
  func testRoutes() async throws {
    let ok = #"{"ok":true}"#
    let household = #"{"householdId":"h"}"#
    expect(
      "POST", "auth/apple/nonce", #"{"nonce":"n1","nonceHash":"h1","expiresAt":999}"#,
      authorized: false)
    let challenge = try await api.auth.appleNonce()
    XCTAssertEqual(challenge.nonce, "n1")
    XCTAssertEqual(challenge.nonceHash, "h1")
    expect(
      "POST", "auth/login", #"{"accessToken":"old","refreshToken":"refresh","userId":"u"}"#,
      body: [
        "identityToken": .string("apple"), "nonce": .string("n1"), "deviceId": .string("d"),
        "nickname": .string("猫"),
      ], authorized: false)
    try await api.auth.login(.identityToken("apple", nonce: "n1"), deviceId: "d", nickname: "猫")
    expect("POST", "households", household)
    _ = try await api.createHousehold()
    expect("POST", "households/invites", #"{"code":"ABC123"}"#)
    _ = try await api.invite()
    expect("POST", "households/join", household, body: ["code": .string("ABC123")])
    _ = try await api.join(code: "ABC123")
    expect("POST", "households/export", "{}")
    _ = try await api.exportPersonal()
    expect("GET", "bootstrap", bootstrap)
    _ = try await api.bootstrap()
    expect("GET", "sync?after_seq=4", "[]")
    _ = try await api.sync(after: 4)
    expect("GET", "conversations/c/messages?limit=50", "[]")
    _ = try await api.messages(in: "c")
    expect(
      "POST", "conversations/c/messages", sent,
      body: ["content": .string("hi"), "client_op_id": .string("op")])
    _ = try await api.send(in: "c", content: "hi", clientOpId: "op")
    expect("POST", "turns/t/cancel", ok)
    _ = try await api.cancelTurn("t")
    expect(
      "PUT", "diaries", #"{"id":"d"}"#,
      body: [
        "content": .string(""), "catAllowed": .bool(false), "date": .string("2026-12-02"),
        "id": .string("d"), "clientOpId": .string("op"),
      ])
    _ = try await api.saveDiary(
      id: "d", date: "2026-12-02", content: "", catAllowed: false, clientOpId: "op")
    expect("PATCH", "memories/m", ok, body: ["content": .string("修订")])
    _ = try await api.editMemory("m", content: "修订")
    expect("DELETE", "memories/m", ok)
    _ = try await api.deleteMemory("m")
    expect(
      "POST", "tickets", #"{"id":"t","runId":"r"}"#,
      body: [
        "target": .string("c"), "kind": .string("delegation"), "content": .string("整理"),
        "sources": .array([]),
      ])
    _ = try await api.createTicket(kind: "delegation", target: "c", content: "整理")
    expect("GET", "tickets", "[]")
    _ = try await api.tickets()
    expect("POST", "tickets/t/supplement", ok, body: ["content": .string("补充")])
    _ = try await api.supplement("t", content: "补充")
    expect("POST", "tickets/t/cancel", ok)
    _ = try await api.cancelTicket("t")
    for provider in ByokProviderPreset.allCases {
      expect(
        "PUT", "byok", #"{"keyMask":"***","verified":true}"#,
        body: ["provider": .string(provider.rawValue), "key": .string("k"), "verify": .bool(true)])
      _ = try await api.configure(provider: provider, key: "k", verify: true)
    }
    expect("GET", "byok", "null")
    _ = try await api.byok()
    expect("GET", "usage?days=30", #"{"rows":[],"remainingBackgroundTokens":0}"#)
    _ = try await api.usage()
    expect("GET", "yard", "{\"intent\":" + yard + ",\"members\":[\"u\"]}")
    _ = try await api.yard()
    for place in YardDestination.allCases {
      expect(
        "POST", "yard/action", yard.replacingOccurrences(of: "bed", with: place.rawValue),
        body: ["location": .string(place.rawValue), "type": .string("invite_seat")])
      let command = try await YardBridgeMapper.command(api.act(.inviteSeat(place)))
      guard case .object(let intent) = command["intent"] else { return XCTFail() }
      XCTAssertEqual(intent["place"], .string(place.rawValue))
      XCTAssertEqual(command["full"], .bool(true))
    }
    expect(
      "PUT", "devices/push-token", ok,
      body: [
        "platform": .string("ios"), "environment": .string("sandbox"), "apnsToken": .string("ff"),
      ])
    _ = try await api.registerPush(token: "ff", environment: "sandbox", platform: "ios")
    expect("DELETE", "devices/push-token", ok)
    _ = try await api.unregisterPush()
    expect("POST", "households/leave", ok)
    _ = try await api.leave()
    expect("POST", "auth/logout", ok)
    try await api.auth.logout()
  }
  func testFiveUnauthorizedShareRotation() async throws {
    let lock = NSLock()
    var waiting: [MockHTTP] = []
    // URLProtocol receives these on the session's serial loading queue.
    MockHTTP.gate = { item in
      guard item.request.value(forHTTPHeaderField: "Authorization") == "Bearer old" else {
        return false
      }
      waiting.append(item)
      if waiting.count == 5 {
        waiting.forEach { $0.respond() }
        waiting.removeAll()
      }
      return true
    }
    defer { MockHTTP.gate = nil }
    var failures = 0
    var refreshes = 0
    var successes = 0
    MockHTTP.route = { request in
      lock.withLock {
        if request.url!.path == "/api/auth/refresh" {
          refreshes += 1
          return (200, #"{"accessToken":"new","refreshToken":"rotated"}"#)
        }
        if request.value(forHTTPHeaderField: "Authorization") == "Bearer old" {
          failures += 1
          return (401, #"{"error":"unauthorized"}"#)
        }
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer new")
        successes += 1
        return (200, "[]")
      }
    }
    try await withThrowingTaskGroup(of: Void.self) { group in
      for _ in 0..<5 { group.addTask { _ = try await self.api.tickets() } }
      try await group.waitForAll()
    }
    XCTAssertEqual(failures, 5)
    XCTAssertEqual(refreshes, 1)
    XCTAssertEqual(successes, 5)
  }
  func testOfflineQueueAndIncrementalReplay() async throws {
    let store = try LocalStore(path: ":memory:")
    let engine = SyncEngine(api: api, store: store)
    try await store.enqueuePendingOp(.message(conversation: "c", content: "hi"), clientOpId: "one")
    try await store.enqueuePendingOp(
      .diary(id: nil, date: "2026-12-02", content: "今天", catAllowed: false), clientOpId: "two")
    MockHTTP.route = { _ in throw URLError(.notConnectedToInternet) }
    do {
      try await engine.synchronize()
      XCTFail()
    } catch {}
    let pending = try await store.pendingOps()
    XCTAssertEqual(pending.map(\.clientOpId), ["one", "two"])
    var writes: [String] = []
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap": return (200, self.bootstrap)
      case "/api/sync":
        if request.url!.query == "after_seq=2", writes.count == 2 {
          return (
            200,
            #"[{"seq":4,"entity_type":"message","entity_id":"m","op":"upsert","payload_json":"{\"id\":\"m\"}"}]"#
          )
        }
        return (200, "[]")
      case "/api/conversations/c/messages", "/api/diaries":
        let body = try JSONDecoder().decode(Row.self, from: requestData(request))
        let isDiary = request.url!.path.hasSuffix("diaries")
        guard case .string(let id) = body[isDiary ? "clientOpId" : "client_op_id"] else {
          throw CloudError.invalid
        }
        writes.append(id)
        return (200, isDiary ? #"{"id":"d"}"# : self.sent)
      default: throw CloudError.invalid
      }
    }
    try await engine.synchronize()
    XCTAssertEqual(writes, ["one", "two"])
    let snapshot = try await engine.coldStart()
    let remaining = try await store.pendingOps()
    XCTAssertEqual(snapshot.seq, 4)
    XCTAssertEqual(snapshot.rows["message"]?["m"]?["id"], .string("m"))
    XCTAssertTrue(remaining.isEmpty)
  }
  func testErrors() async throws {
    for code: CloudError in [
      .forbidden, .invalid, .capacity, .conflict, .model_error, .byok_unauthorized,
      .model_rate_limited, .byok_quota_exceeded, .unauthorized,
    ] {
      MockHTTP.route = { _ in
        (code == .unauthorized ? 401 : 400, "{\"error\":\"\(code.rawValue)\"}")
      }
      do {
        _ = try await api.tickets()
        XCTFail()
      } catch { XCTAssertEqual(error as? CloudError, code) }
    }
  }
  func testLoadOlderMessagesPaginationAndDisconnectUnsyncedGuard() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u"))
    let session = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://example.org")!,
        path: dir.appendingPathComponent("cloud.sqlite").path,
        tokens: tokens,
        session: URLSession(configuration: config))
    }
    var seenBefore: String?
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":10,"members":[],"conversations":[{"id":"c","kind":"group"}],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/conversations/c/messages":
        let components = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)
        let before = components?.queryItems?.first(where: { $0.name == "before" })?.value
        if let before {
          seenBefore = before
          return (
            200,
            #"[{"id":"m0","conversation_id":"c","content":"更早的消息","created_at":1}]"#
          )
        }
        return (
          200,
          #"[{"id":"m1","conversation_id":"c","content":"最近的消息","created_at":2}]"#
        )
      case "/api/sync": return (200, "[]")
      case "/api/yard":
        return (
          200,
          #"{"intent":{"action":"watch","since":1,"location":"house","activity":"watch","mood":"calm","waterLevel":0,"companionSeat":null,"weather":"sunny"},"members":["u"]}"#
        )
      default: throw CloudError.invalid
      }
    }
    try await session.refresh()
    let loaded = try await session.loadOlderMessages(in: "c")
    XCTAssertEqual(loaded, 1)
    XCTAssertEqual(seenBefore, "m1")
    let snap = await MainActor.run { session.snapshot }
    XCTAssertEqual(snap?.rows["message"]?["m0"]?["content"], JSONValue.string("更早的消息"))

    // 模拟离线写入滞留队列，登出时必须拦截并保留 pending_ops
    try await session.store.enqueuePendingOp(
      .message(conversation: "c", content: "未发送的草稿"), clientOpId: "unsent-1")
    MockHTTP.route = { request in
      if request.url!.path == "/api/auth/logout" { return (200, #"{"ok":true}"#) }
      throw URLError(.notConnectedToInternet)
    }
    do {
      try await session.disconnect()
      XCTFail("Expected unsyncedChanges guard")
    } catch let error as CloudError {
      XCTAssertEqual(error, .unsyncedChanges)
    }
    let preserved = try await session.store.pendingOps()
    XCTAssertEqual(preserved.map { $0.clientOpId }, ["unsent-1"])
    let stillSignedIn = await MainActor.run { session.signedIn }
    XCTAssertTrue(stillSignedIn)

    // 显式确认放弃后才清理退出
    try await session.disconnect(discardUnsynced: true)
    let afterDiscard = try await session.store.pendingOps()
    XCTAssertTrue(afterDiscard.isEmpty)
    let signedInAfter = await MainActor.run { session.signedIn }
    XCTAssertFalse(signedInAfter)
  }
}
