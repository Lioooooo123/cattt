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
      XCTAssertEqual(request.value(forHTTPHeaderField: "X-Timezone"), TimeZone.current.identifier)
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
    expect("GET", "settings", #"{"allowProactive":false}"#)
    let initial = try await api.settings()
    XCTAssertFalse(initial.allowProactive)
    expect("PUT", "settings", #"{"allowProactive":true}"#, body: ["allowProactive": .bool(true)])
    let changed = try await api.setProactive(true)
    XCTAssertTrue(changed.allowProactive)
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

  func testHealthUnavailableAndNeedsHouseholdFlag() async throws {
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/healthz": return (200, #"{"ok":true,"service":"cattt-edge"}"#)
      case "/api/bootstrap": return (403, #"{"error":"forbidden"}"#)
      case "/api/auth/login": return (503, #"{"error":"unavailable"}"#)
      default: return (503, "temporarily unavailable")
      }
    }
    let health = try await api.health()
    XCTAssertEqual(health, HealthStatus(ok: true, service: "cattt-edge"))
    do {
      try await api.auth.login(.email("a@test.com"), deviceId: "d", nickname: "猫")
      XCTFail("Expected unavailable")
    } catch let error as CloudError {
      XCTAssertEqual(error, .unavailable)
      XCTAssertFalse(error.localizedMessage.isEmpty)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u1"))
    let session = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!, path: ":memory:", tokens: tokens,
        session: URLSession(configuration: config))
    }
    do {
      try await session.refresh()
      XCTFail("Expected forbidden")
    } catch let error as CloudError {
      XCTAssertEqual(error, .forbidden)
    }
    let needs = await MainActor.run { session.needsHousehold }
    XCTAssertTrue(needs)
  }

  func testEdgeSchemaProjectionLiveTurnAndDiaryDateKey() throws {
    let snapshot = LocalSnapshot(
      seq: 10,
      rows: [
        "member": [
          "u1": ["id": .string("u1"), "nickname": .string("阿喵")],
          "u2": ["id": .string("u2"), "nickname": .string("小鱼")],
        ],
        "conversation": [
          "grp": ["id": .string("grp"), "kind": .string("group")],
          "dm": ["id": .string("dm"), "kind": .string("dm")],
        ],
        "message": [
          "m1": [
            "id": .string("m1"), "conversation_id": .string("grp"),
            "sender_kind": .string("member"), "sender_member_id": .string("u1"),
            "status": .string("done"), "content": .string("早上好"),
            "client_op_id": .string("op-1"), "created_at": .int(100),
          ],
          "m2": [
            "id": .string("m2"), "conversation_id": .string("grp"),
            "sender_kind": .string("member"), "sender_member_id": .string("u2"),
            "status": .string("done"), "content": .string("今天喝奶茶吗"),
            "created_at": .int(200),
          ],
          "m3": [
            "id": .string("m3"), "conversation_id": .string("grp"),
            "sender_kind": .string("cat"), "status": .string("done"),
            "content": .string("喵，我也要看"), "created_at": .int(300),
          ],
        ],
        "diary": [
          "d1": [
            "id": .string("d1"), "date_key": .string("2026-11-30"),
            "content": .string("旧日记"), "cat_allowed": .int(1),
            "created_at": .int(1000),
          ]
        ],
        "cat_diary": [
          "c1": [
            "id": .string("c1"), "date_key": .string("2026-12-01"),
            "summary": .string("今天晒太阳了"), "created_at": .int(2000),
          ]
        ],
      ],
      ownerUserId: "u1")

    var stream = TurnStreamAccumulator()
    try stream.apply(
      RealtimeEvent(
        type: "turn.delta", turnId: "t-partner", messageId: nil, conversationId: "grp",
        content: nil, delta: "伙伴触发的流式回复", offset: 0, error: nil, intent: nil, members: nil,
        id: nil))

    let pending: [PendingOp] = [
      // Already confirmed by server (`op-1`) -> must NOT duplicate
      PendingOp(clientOpId: "op-1", write: .message(conversation: "grp", content: "早上好"), createdAt: 100),
      // Still pending -> must appear
      PendingOp(clientOpId: "op-2", write: .message(conversation: "grp", content: "刚发的"), createdAt: 400),
      // Pending permission revoke on existing diary d1 -> must override catAllowed to false
      PendingOp(
        clientOpId: "op-d1",
        write: .diary(id: "d1", date: "2026-11-30", content: "旧日记", catAllowed: false),
        createdAt: 1500),
    ]

    let msgs = CloudProjection.messages(
      in: "grp", snapshot: snapshot, stream: stream, pendingOps: pending, currentUserId: "u1")
    XCTAssertEqual(msgs.map(\.senderName), ["我", "小鱼", "团子", "团子", "我"])
    XCTAssertEqual(msgs.map(\.content), ["早上好", "今天喝奶茶吗", "喵，我也要看", "伙伴触发的流式回复", "刚发的"])
    XCTAssertEqual(msgs[3].status, .streaming)
    XCTAssertEqual(msgs[4].status, .sending)

    let diaries = CloudProjection.diaries(snapshot: snapshot, pendingOps: pending)
    XCTAssertEqual(diaries.count, 2)
    XCTAssertEqual(diaries[0].dateKey, "2026-11-30")
    XCTAssertFalse(diaries[0].catAllowed)
    XCTAssertTrue(diaries[0].isPending)
    XCTAssertEqual(diaries[1].dateKey, "2026-12-01")
    XCTAssertTrue(diaries[1].isCatDiary)
  }

  func testCanonicalEndpointCrossAccountIsolationAndNonBlockingPermanentWriteFailure() async throws
  {
    XCTAssertEqual(
      CloudEndpointKey.canonical(URL(string: "http://127.0.0.1:8787/#a")!),
      CloudEndpointKey.canonical(URL(string: "http://127.0.0.1:8787/#b")!))
    XCTAssertEqual(
      CloudEndpointKey.canonical(URL(string: "HTTPS://Cattt.Example.COM:443/")!),
      "https://cattt.example.com")

    let tmpDB = FileManager.default.temporaryDirectory.appendingPathComponent(
      "cattt-iso-\(UUID().uuidString).sqlite"
    ).path
    defer { try? FileManager.default.removeItem(atPath: tmpDB) }

    // Account A populates cache
    let storeA = try LocalStore(path: tmpDB)
    try await storeA.setOwnerUserId("user-A")
    try await storeA.applyBootstrap(
      Bootstrap(
        latestSeq: 1, members: [], conversations: [],
        diaries: [
          [
            "id": .string("secret-a"), "date_key": .string("2026-12-01"),
            "content": .string("A 的私密日记"), "cat_allowed": .int(0), "created_at": .int(1),
          ]
        ],
        catDiaries: [], soul: [], snapshots: []))

    // Account B opens the SAME SQLite file -> must wipe A's cache before publishing!
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokensB = InMemoryTokenStore()
    tokensB.write(Tokens(accessToken: "tb", refreshToken: "rb", userId: "user-B"))
    let sessionB = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!, path: tmpDB, tokens: tokensB,
        session: URLSession(configuration: config))
    }
    try await sessionB.loadCached()
    let snapB = await MainActor.run { sessionB.snapshot }
    XCTAssertNil(snapB?.rows["diary"]?["secret-a"])
    XCTAssertEqual(snapB?.ownerUserId, "user-B")

    // Permanent 409 on op-bad must NOT block op-good, and server-order pagination tracks exhaustion
    var sentOps: [String] = []
    var seenBefore: String?
    MockHTTP.route = { request in
      let path = request.url!.path
      switch path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":1,"members":[],"conversations":[{"id":"dm","kind":"dm"}],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/conversations/dm/messages":
        if request.httpMethod == "POST" {
          let body = try JSONDecoder().decode(Row.self, from: requestData(request))
          if case .string(let op) = body["client_op_id"] {
            sentOps.append(op)
            if op == "op-bad" { return (409, #"{"error":"conflict"}"#) }
          }
          return (
            202,
            #"{"userMessage":{},"assistantMessage":{},"turnId":"t1","seq":2,"duplicate":false}"#
          )
        }
        let before = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?
          .first(where: { $0.name == "before" })?.value
        if let before {
          seenBefore = before
          return (200, "[]")
        }
        // Same timestamp, server rowid order has "z-first" BEFORE "a-second"
        return (
          200,
          #"[{"id":"z-first","conversation_id":"dm","sender_kind":"member","content":"1","created_at":500},{"id":"a-second","conversation_id":"dm","sender_kind":"member","content":"2","created_at":500}]"#
        )
      case "/api/sync": return (200, "[]")
      case "/api/yard":
        return (
          200,
          #"{"intent":{"action":"watch","since":1,"location":"house","activity":"watch","mood":"calm","waterLevel":0,"companionSeat":null,"weather":"sunny"},"members":["user-B"]}"#
        )
      default: return (200, #"{"ok":true}"#)
      }
    }

    try await sessionB.store.enqueuePendingOp(
      .message(conversation: "dm", content: "坏消息"), clientOpId: "op-bad")
    try await sessionB.store.enqueuePendingOp(
      .message(conversation: "dm", content: "好消息"), clientOpId: "op-good")
    try await sessionB.refresh()
    XCTAssertEqual(sentOps, ["op-bad", "op-good"])
    let remaining = await MainActor.run { sessionB.pendingOps }
    XCTAssertEqual(remaining.map(\.clientOpId), ["op-bad"])
    XCTAssertEqual(remaining.first?.failedReason, .conflict)

    // Discard failed op and verify server-order pagination anchor ("z-first", not lexicographical "a-second")
    try await sessionB.discardPendingOp("op-bad")
    let afterDiscard = await MainActor.run { sessionB.pendingOps }
    XCTAssertTrue(afterDiscard.isEmpty)

    let olderCount = try await sessionB.loadOlderMessages(in: "dm", limit: 50)
    XCTAssertEqual(olderCount, 0)
    XCTAssertEqual(seenBefore, "z-first")
    let hasMore = await MainActor.run { sessionB.hasMoreHistory(in: "dm") }
    XCTAssertFalse(hasMore)
  }

  func testInvalidatedInFlightLoginCannotOverwriteReplacementToken() async throws {
    let sharedTokens = InMemoryTokenStore()
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let url = URL(string: "https://cat.invalid")!

    let sessionA = try await MainActor.run {
      try CloudSession(
        baseURL: url, path: ":memory:", tokens: sharedTokens,
        session: URLSession(configuration: config))
    }
    let sessionB = try await MainActor.run {
      try CloudSession(
        baseURL: url, path: ":memory:", tokens: sharedTokens,
        session: URLSession(configuration: config))
    }

    let lock = NSLock()
    var heldA: MockHTTP?
    let gateHit = expectation(description: "Session A login reached HTTP layer")
    MockHTTP.gate = { item in
      let body = (try? requestData(item.request)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
      if body.contains("alice@test.com") {
        lock.withLock { heldA = item }
        gateHit.fulfill()
        return true
      }
      return false
    }
    defer { MockHTTP.gate = nil }

    MockHTTP.route = { request in
      let body = String(data: try requestData(request), encoding: .utf8) ?? ""
      if body.contains("alice@test.com") {
        return (200, #"{"accessToken":"tok-A","refreshToken":"ref-A","userId":"user-A"}"#)
      }
      return (200, #"{"accessToken":"tok-B","refreshToken":"ref-B","userId":"user-B"}"#)
    }

    let taskA = Task {
      try await sessionA.login(.email("alice@test.com"), deviceId: "d1", nickname: "A")
    }
    await fulfillment(of: [gateHit], timeout: 2.0)

    // Invalidate Session A before its HTTP response arrives, then log in Session B on the same Keychain slot
    await sessionA.invalidate()
    try await sessionB.login(.email("bob@test.com"), deviceId: "d1", nickname: "B")
    XCTAssertEqual(sharedTokens.read()?.userId, "user-B")

    // Release Session A's stale HTTP response -> must be rejected and NEVER overwrite user-B's token!
    lock.withLock { heldA }?.respond()
    do {
      try await taskA.value
      XCTFail("Expected invalidated login to throw CancellationError")
    } catch is CancellationError {
      // Expected
    }
    XCTAssertEqual(sharedTokens.read()?.userId, "user-B")
    XCTAssertEqual(sharedTokens.read()?.accessToken, "tok-B")
  }

  func testOfflineDiaryRevocationConfirmedWriteSurvivesSync503PersistedAnchorAndTurnFailedScoping()
    async throws
  {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let dbPath = dir.appendingPathComponent("cloud.sqlite").path

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u1"))
    let session = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!, path: dbPath, tokens: tokens,
        session: URLSession(configuration: config))
    }

    // 1. Offline new diary -> revoke offline in-place -> MUST NOT duplicate pending op
    try await session.enqueueLocal(
      .diary(id: nil, date: "2026-12-02", content: "离线日记", catAllowed: true),
      clientOpId: "op-offline-diary")
    MockHTTP.route = { _ in throw URLError(.notConnectedToInternet) }
    try? await session.updateDiaryVisibility(
      cloudId: nil, pendingOpId: "op-offline-diary", date: "2026-12-02", content: "离线日记",
      catAllowed: false)
    let opsAfterRevoke = await MainActor.run { session.pendingOps }
    XCTAssertEqual(opsAfterRevoke.count, 1)
    XCTAssertEqual(opsAfterRevoke.first?.clientOpId, "op-offline-diary")
    if case .diary(let id, _, _, let catAllowed) = opsAfterRevoke.first?.write {
      XCTAssertNil(id)
      XCTAssertFalse(catAllowed)
    } else {
      XCTFail("Expected diary write")
    }

    // 2. Reconnect: diary PUT succeeds, message POST succeeds (202), then post-write /sync returns 503!
    // Confirmed diary and message MUST remain locally stored & pending_ops MUST be empty.
    var diaryPuts = 0
    var syncCalls = 0
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":1,"members":[],"conversations":[{"id":"dm","kind":"dm"},{"id":"grp","kind":"group"}],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/diaries":
        diaryPuts += 1
        let body = try JSONDecoder().decode(Row.self, from: requestData(request))
        XCTAssertEqual(body["clientOpId"], .string("op-offline-diary"))
        XCTAssertEqual(body["catAllowed"], .bool(false))
        return (200, #"{"id":"d-server-1"}"#)
      case "/api/conversations/dm/messages":
        if request.httpMethod == "POST" {
          return (
            202,
            #"{"userMessage":{"id":"m-confirmed","conversation_id":"dm","sender_kind":"member","sender_member_id":"u1","content":"确认消息","client_op_id":"op-msg-1","created_at":900},"assistantMessage":{},"turnId":"t-confirmed","seq":2,"duplicate":false}"#
          )
        }
        return (
          200,
          #"[{"id":"z-first","conversation_id":"dm","sender_kind":"member","content":"1","created_at":500},{"id":"a-second","conversation_id":"dm","sender_kind":"member","content":"2","created_at":500}]"#
        )
      case "/api/conversations/grp/messages":
        return (200, "[]")
      case "/api/sync":
        syncCalls += 1
        if syncCalls == 1 || syncCalls == 3 { return (503, #"{"error":"unavailable"}"#) }
        return (200, "[]")
      case "/api/yard":
        return (
          200,
          #"{"intent":{"action":"watch","since":1,"location":"house","activity":"watch","mood":"calm","waterLevel":0,"companionSeat":null,"weather":"sunny"},"members":["u1"]}"#
        )
      default:
        return (200, #"{"ok":true}"#)
      }
    }
    try await session.enqueueLocal(
      .message(conversation: "dm", content: "确认消息"), clientOpId: "op-msg-1")
    let queuedBeforeSync = await MainActor.run { session.pendingOps.map(\.clientOpId) }
    XCTAssertEqual(queuedBeforeSync, ["op-offline-diary", "op-msg-1"])
    // First sync fails pre-write catchUp with 503 -> BOTH pending ops must stay preserved!
    do {
      try await session.syncQueued()
      XCTFail("Expected pre-write sync 503 error")
    } catch let error as CloudError {
      XCTAssertEqual(error, .unavailable)
    }
    let afterPreWrite503 = await MainActor.run { session.pendingOps.map(\.clientOpId) }
    XCTAssertEqual(afterPreWrite503, ["op-offline-diary", "op-msg-1"])
    // Second sync passes pre-write catchUp, drains both writes, then fails post-write catchUp with 503!
    do {
      try await session.syncQueued()
      XCTFail("Expected post-write sync 503 error")
    } catch let error as CloudError {
      XCTAssertEqual(error, .unavailable)
    }
    XCTAssertEqual(diaryPuts, 1)
    let remainingOps = await MainActor.run { session.pendingOps }
    XCTAssertEqual(remainingOps.map(\.clientOpId), [])
    let confirmedSnap = await MainActor.run { session.snapshot }
    XCTAssertEqual(
      confirmedSnap?.rows["message"]?["m-confirmed"]?["content"], .string("确认消息"))
    XCTAssertEqual(
      confirmedSnap?.rows["diary"]?["d-server-1"]?["cat_allowed"], .int(0))

    // 3. Restart a brand-new CloudSession on the same SQLite DB -> persisted pagination anchor "z-first" must survive!
    let restarted = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!, path: dbPath, tokens: tokens,
        session: URLSession(configuration: config))
    }
    try await restarted.loadCached()
    var seenBeforeAfterRestart: String?
    MockHTTP.route = { request in
      if request.url!.path == "/api/conversations/dm/messages" {
        seenBeforeAfterRestart = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
          .queryItems?.first(where: { $0.name == "before" })?.value
        return (200, "[]")
      }
      return (200, "[]")
    }
    _ = try await restarted.loadOlderMessages(in: "dm", limit: 50)
    XCTAssertEqual(seenBeforeAfterRestart, "z-first")

    // 4. Failed diary revoke must NOT lie about catAllowed; turn.failed without conversationId must NOT bleed into grp
    let projectionSnap = LocalSnapshot(
      seq: 5,
      rows: [
        "diary": [
          "d1": [
            "id": .string("d1"), "date_key": .string("2026-12-02"), "content": .string("原文"),
            "cat_allowed": .int(1), "created_at": .int(100),
          ]
        ],
        "message": [
          "m-dm": [
            "id": .string("m-dm"), "conversation_id": .string("dm"),
            "sender_kind": .string("cat"), "status": .string("streaming"),
            "content": .string("一半"), "created_at": .int(100),
          ],
          "m-grp": [
            "id": .string("m-grp"), "conversation_id": .string("grp"),
            "sender_kind": .string("member"), "sender_member_id": .string("u1"),
            "status": .string("done"), "content": .string("群聊"), "created_at": .int(200),
          ],
        ],
      ],
      ownerUserId: "u1")
    let failedRevoke = PendingOp(
      clientOpId: "op-revoke-fail",
      write: .diary(id: "d1", date: "2026-12-02", content: "原文", catAllowed: false),
      createdAt: 200,
      failedReason: .conflict)
    let projectedDiaries = CloudProjection.diaries(
      snapshot: projectionSnap, pendingOps: [failedRevoke])
    XCTAssertEqual(projectedDiaries.count, 1)
    XCTAssertTrue(projectedDiaries[0].catAllowed)
    XCTAssertEqual(projectedDiaries[0].failedReason, .conflict)

    var failStream = TurnStreamAccumulator()
    try failStream.apply(
      RealtimeEvent(
        type: "turn.failed", turnId: "m-dm", messageId: nil, conversationId: nil,
        content: nil, delta: nil, offset: nil, error: .model_error, intent: nil, members: nil,
        id: nil))
    let grpMsgs = CloudProjection.messages(
      in: "grp", snapshot: projectionSnap, stream: failStream, pendingOps: [], currentUserId: "u1")
    XCTAssertEqual(grpMsgs.map(\.id), ["m-grp"])
    let dmMsgs = CloudProjection.messages(
      in: "dm", snapshot: projectionSnap, stream: failStream, pendingOps: [], currentUserId: "u1")
    XCTAssertEqual(dmMsgs.first?.status, .failed(.model_error))

    // 5. Legacy pre-owner local.sqlite unowned pending_ops can be inspected and scoped-cleared safely
    let legacyPath = dir.appendingPathComponent("legacy.sqlite").path
    let legacyStore = try LocalStore(path: legacyPath)
    try await legacyStore.enqueuePendingOp(
      .message(conversation: "dm", content: "旧草稿1"), clientOpId: "legacy-1")
    try await legacyStore.enqueuePendingOp(
      .message(conversation: "dm", content: "旧草稿2"), clientOpId: "legacy-2")
    let foundLegacy = try LocalStore.inspectUnownedLegacyPendingOps(at: legacyPath)
    XCTAssertEqual(foundLegacy.map(\.clientOpId), ["legacy-1", "legacy-2"])
    // Scoped deletion removes ONLY confirmed IDs, preserving any unconfirmed op.
    let deletedCount = try LocalStore.clearLegacyPendingOps(
      at: legacyPath, expectedClientOpIds: ["legacy-1"])
    XCTAssertEqual(deletedCount, 1)
    XCTAssertEqual(
      try LocalStore.inspectUnownedLegacyPendingOps(at: legacyPath).map(\.clientOpId), ["legacy-2"])
    // Once owned, clearLegacyPendingOps MUST refuse to delete!
    try await legacyStore.setOwnerUserId("u1")
    XCTAssertThrowsError(
      try LocalStore.clearLegacyPendingOps(at: legacyPath, expectedClientOpIds: ["legacy-2"]))
  }

  func testInFlightDiaryCreateRevocationIsNeverSwallowedAndPreservesPendingStatus() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u1"))
    let session = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!,
        path: dir.appendingPathComponent("inflight.sqlite").path,
        tokens: tokens,
        session: URLSession(configuration: config))
    }

    let lock = NSLock()
    var heldCreate: MockHTTP?
    var receivedDiaryBodies: [Row] = []
    let createDispatched = expectation(description: "In-flight diary create reached HTTP layer")

    MockHTTP.gate = { item in
      if item.request.url?.path == "/api/diaries", item.request.httpMethod == "PUT" {
        let body = (try? requestData(item.request)).flatMap {
          try? JSONDecoder().decode(Row.self, from: $0)
        }
        if body?["clientOpId"] == .string("op-create-inflight") {
          lock.withLock { heldCreate = item }
          createDispatched.fulfill()
          return true
        }
      }
      return false
    }
    defer { MockHTTP.gate = nil }

    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":1,"members":[],"conversations":[{"id":"dm","kind":"dm"}],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/conversations/dm/messages", "/api/sync":
        return (200, "[]")
      case "/api/diaries":
        let body = try JSONDecoder().decode(Row.self, from: requestData(request))
        lock.withLock { receivedDiaryBodies.append(body) }
        return (200, #"{"id":"d-inflight-1"}"#)
      default:
        return (200, #"{"ok":true}"#)
      }
    }

    // 1. Enqueue new diary with catAllowed=true and start syncing (create HTTP call is held in flight)
    try await session.enqueueLocal(
      .diary(id: nil, date: "2026-12-02", content: "在途日记", catAllowed: true),
      clientOpId: "op-create-inflight")
    let syncTask = Task { try await session.syncQueued() }
    await fulfillment(of: [createDispatched], timeout: 2.0)

    // 2. While create is in flight, user revokes catAllowed=false!
    // Must queue a separate durable follow-up op instead of mutating the dispatched create op.
    let revokeTask = Task {
      try await session.updateDiaryVisibility(
        cloudId: nil, pendingOpId: "op-create-inflight", date: "2026-12-02", content: "在途日记",
        catAllowed: false)
    }

    // Poll briefly until follow-up op is durably persisted in SQLite while create is still held
    for _ in 0..<40 {
      let ops = try await session.store.pendingOps(includeFailed: true)
      if ops.contains(where: {
        if case .diaryFollowUp(let target, _, _, let allow) = $0.write {
          return target == "op-create-inflight" && !allow
        }
        return false
      }) {
        break
      }
      try await Task.sleep(nanoseconds: 10_000_000)
    }

    let opsDuringFlight = try await session.store.pendingOps(includeFailed: true)
    XCTAssertEqual(opsDuringFlight.count, 2)
    XCTAssertEqual(opsDuringFlight[0].clientOpId, "op-create-inflight")
    XCTAssertTrue(opsDuringFlight[0].dispatched)
    if case .diary(_, _, _, let createAllowed) = opsDuringFlight[0].write {
      XCTAssertTrue(createAllowed)
    } else {
      XCTFail("Original create op must stay intact")
    }
    let projectedDuringFlight = CloudProjection.diaries(
      snapshot: await MainActor.run { session.snapshot }, pendingOps: opsDuringFlight)
    XCTAssertEqual(projectedDuringFlight.count, 1)
    XCTAssertFalse(projectedDuringFlight[0].catAllowed)
    XCTAssertEqual(projectedDuringFlight[0].confirmedCatAllowed, true)
    XCTAssertTrue(projectedDuringFlight[0].isPending)

    // 3. Release the held create response -> SyncEngine MUST promote follow-up and send a second PUT!
    lock.withLock { heldCreate }?.respond()
    try await syncTask.value
    try await revokeTask.value

    let bodies = lock.withLock { receivedDiaryBodies }
    XCTAssertEqual(bodies.count, 2)
    XCTAssertEqual(bodies[0]["clientOpId"], .string("op-create-inflight"))
    XCTAssertEqual(bodies[0]["catAllowed"], .bool(true))
    XCTAssertEqual(bodies[1]["id"], .string("d-inflight-1"))
    XCTAssertEqual(bodies[1]["catAllowed"], .bool(false))
    XCTAssertNotEqual(bodies[1]["clientOpId"], .string("op-create-inflight"))

    let finalOps = await MainActor.run { session.pendingOps }
    XCTAssertTrue(finalOps.isEmpty)
    let finalSnap = await MainActor.run { session.snapshot }
    XCTAssertEqual(finalSnap?.rows["diary"]?["d-inflight-1"]?["cat_allowed"], .int(0))

    // 4. Existing confirmed cloud diary with pending revoke preserves confirmedCatAllowed=true for "撤回待同步"
    let existingSnap = LocalSnapshot(
      seq: 2,
      rows: [
        "diary": [
          "d-cloud": [
            "id": .string("d-cloud"), "date_key": .string("2026-12-02"), "content": .string("已有日记"),
            "cat_allowed": .int(1), "created_at": .int(100),
          ]
        ]
      ],
      ownerUserId: "u1")
    let pendingRevoke = PendingOp(
      clientOpId: "op-revoke-cloud",
      write: .diary(id: "d-cloud", date: "2026-12-02", content: "已有日记", catAllowed: false),
      createdAt: 200)
    let projectedExisting = CloudProjection.diaries(
      snapshot: existingSnap, pendingOps: [pendingRevoke])
    XCTAssertEqual(projectedExisting.count, 1)
    XCTAssertFalse(projectedExisting[0].catAllowed)
    XCTAssertEqual(projectedExisting[0].confirmedCatAllowed, true)
    XCTAssertTrue(projectedExisting[0].isPending)
  }

  func testQueuedDiaryRevokedBehindInFlightHeadOpAndDiscardCleansDependentFollowUpForLogout()
    async throws
  {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u1"))
    let session = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!,
        path: dir.appendingPathComponent("head-race.sqlite").path,
        tokens: tokens,
        session: URLSession(configuration: config))
    }

    let lock = NSLock()
    var heldHead: MockHTTP?
    var heldFailCreate: MockHTTP?
    var sentDiaryBodies: [Row] = []
    let headHit = expectation(description: "Head message op reached HTTP layer")
    let failCreateHit = expectation(description: "Failing diary create reached HTTP layer")

    MockHTTP.gate = { item in
      if item.request.url?.path == "/api/conversations/dm/messages", item.request.httpMethod == "POST"
      {
        lock.withLock { heldHead = item }
        headHit.fulfill()
        return true
      }
      if item.request.url?.path == "/api/diaries", item.request.httpMethod == "PUT" {
        let body = (try? requestData(item.request)).flatMap {
          try? JSONDecoder().decode(Row.self, from: $0)
        }
        if body?["clientOpId"] == .string("op-create-will-fail") {
          lock.withLock { heldFailCreate = item }
          failCreateHit.fulfill()
          return true
        }
      }
      return false
    }
    defer { MockHTTP.gate = nil }

    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":1,"members":[],"conversations":[{"id":"dm","kind":"dm"}],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/conversations/dm/messages":
        if request.httpMethod == "POST" {
          return (
            202,
            #"{"userMessage":{"id":"m-head","conversation_id":"dm","sender_kind":"member","sender_member_id":"u1","content":"队首","client_op_id":"op-head","created_at":100},"assistantMessage":{},"turnId":"t-head","seq":2,"duplicate":false}"#
          )
        }
        return (200, "[]")
      case "/api/diaries":
        let body = try JSONDecoder().decode(Row.self, from: requestData(request))
        lock.withLock { sentDiaryBodies.append(body) }
        if body["clientOpId"] == .string("op-create-will-fail") {
          return (409, #"{"error":"conflict"}"#)
        }
        return (200, #"{"id":"d-behind"}"#)
      case "/api/sync":
        return (200, "[]")
      case "/api/auth/logout":
        return (200, #"{"ok":true}"#)
      default:
        return (200, #"{"ok":true}"#)
      }
    }

    // 1. Enqueue head message + trailing undispatched diary (catAllowed=true)
    try await session.enqueueLocal(
      .message(conversation: "dm", content: "队首"), clientOpId: "op-head")
    try await session.enqueueLocal(
      .diary(id: nil, date: "2026-12-02", content: "队尾日记", catAllowed: true),
      clientOpId: "op-behind-diary")
    let firstSync = Task { try await session.syncQueued() }
    await fulfillment(of: [headHit], timeout: 2.0)

    // 2. While op-head is in flight, revoke op-behind-diary (still dispatched=0) -> must mutate in-place
    // and SyncEngine MUST read the fresh payload (`catAllowed=false`) atomically when claiming it!
    let revokeBehind = Task {
      try await session.updateDiaryVisibility(
        cloudId: nil, pendingOpId: "op-behind-diary", date: "2026-12-02", content: "队尾日记",
        catAllowed: false)
    }
    for _ in 0..<40 {
      let ops = try await session.store.pendingOps(includeFailed: true)
      if let trailing = ops.first(where: { $0.clientOpId == "op-behind-diary" }),
        case .diary(_, _, _, let allowed) = trailing.write, !allowed
      {
        break
      }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    lock.withLock { heldHead }?.respond()
    try await firstSync.value
    try await revokeBehind.value

    let firstBatch = lock.withLock { sentDiaryBodies }
    XCTAssertEqual(firstBatch.count, 1)
    XCTAssertEqual(firstBatch[0]["clientOpId"], .string("op-behind-diary"))
    XCTAssertEqual(firstBatch[0]["catAllowed"], .bool(false))
    let behindSnap = await MainActor.run { session.snapshot }
    XCTAssertEqual(behindSnap?.rows["diary"]?["d-behind"]?["cat_allowed"], .int(0))

    // 3. Dispatched create fails permanently after follow-up revoke is queued -> discarding create
    // MUST also remove the dependent follow-up so normal logout succeeds without unsyncedChanges!
    try await session.enqueueLocal(
      .diary(id: nil, date: "2026-12-02", content: "会失败的日记", catAllowed: true),
      clientOpId: "op-create-will-fail")
    let failSync = Task { try await session.syncQueued() }
    await fulfillment(of: [failCreateHit], timeout: 2.0)
    let queueFollowUp = Task {
      try await session.updateDiaryVisibility(
        cloudId: nil, pendingOpId: "op-create-will-fail", date: "2026-12-02",
        content: "会失败的日记", catAllowed: false)
    }
    for _ in 0..<40 {
      let ops = try await session.store.pendingOps(includeFailed: true)
      if ops.contains(where: {
        if case .diaryFollowUp(let target, _, _, _) = $0.write {
          return target == "op-create-will-fail"
        }
        return false
      }) {
        break
      }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    lock.withLock { heldFailCreate }?.respond()
    try await failSync.value
    try await queueFollowUp.value

    // Create op is now permanently failed (409) and follow-up is waiting on it.
    let beforeDiscard = await MainActor.run { session.pendingOps }
    XCTAssertEqual(beforeDiscard.count, 2)
    XCTAssertEqual(beforeDiscard.first?.failedReason, .conflict)

    // Discard failed create -> dependent follow-up MUST be removed in the same transaction!
    try await session.discardPendingOp("op-create-will-fail")
    let afterDiscard = await MainActor.run { session.pendingOps }
    XCTAssertTrue(afterDiscard.isEmpty)

    // Normal logout (discardUnsynced: false) MUST succeed cleanly!
    try await session.disconnect(leaving: false, discardUnsynced: false)
    let signedIn = await MainActor.run { session.signedIn }
    XCTAssertFalse(signedIn)

    // 4. Replaying a lost-response diary create after another device already revoked it (delivered via sync)
    // MUST preserve the synced server `cat_allowed=0` locally even if post-write sync returns 503.
    let replayTokens = InMemoryTokenStore()
    replayTokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u1"))
    let replaySession = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!,
        path: dir.appendingPathComponent("replay-cross-device.sqlite").path,
        tokens: replayTokens,
        session: URLSession(configuration: config))
    }
    try await replaySession.enqueueLocal(
      .diary(id: nil, date: "2026-12-02", content: "跨端日记", catAllowed: true),
      clientOpId: "op-create-lost")
    var replaySyncCalls = 0
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":2,"members":[],"conversations":[{"id":"dm","kind":"dm"}],"diaries":[{"id":"d-cross","date_key":"2026-12-02","content":"跨端日记","cat_allowed":0,"client_op_id":"op-revoke-other","created_at":100}],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/conversations/dm/messages":
        return (200, "[]")
      case "/api/sync":
        replaySyncCalls += 1
        return replaySyncCalls == 1 ? (200, "[]") : (503, #"{"error":"unavailable"}"#)
      case "/api/diaries":
        // Server idempotently returns the existing revoked diary ID without re-authorizing it.
        return (200, #"{"id":"d-cross"}"#)
      default:
        return (200, #"{"ok":true}"#)
      }
    }
    try? await replaySession.syncQueued()
    let replaySnap = await MainActor.run { replaySession.snapshot }
    XCTAssertEqual(replaySnap?.rows["diary"]?["d-cross"]?["cat_allowed"], .int(0))

    // 5. Replaying an old revoke (`id != nil`, `catAllowed=false`) AFTER another device re-authorized
    // (`cat_allowed=1`): server returns authoritative `diary` row (`cat_allowed=1`), and local SQLite
    // MUST preserve `cat_allowed=1` even when subsequent `/sync` has no new events.
    try await replaySession.enqueueLocal(
      .diary(id: "d-cross", date: "2026-12-02", content: "跨端日记", catAllowed: false),
      clientOpId: "op-revoke-old")
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/sync":
        return (200, "[]")
      case "/api/diaries":
        return (
          200,
          #"{"id":"d-cross","diary":{"id":"d-cross","date_key":"2026-12-02","content":"跨端日记","cat_allowed":1,"client_op_id":"op-reauth-other","created_at":100}}"#
        )
      default:
        return (200, #"{"ok":true}"#)
      }
    }
    try await replaySession.syncQueued()
    let afterRevokeReplay = await MainActor.run { replaySession.snapshot }
    XCTAssertEqual(afterRevokeReplay?.rows["diary"]?["d-cross"]?["cat_allowed"], .int(1))
    let opsAfterReplay = await MainActor.run { replaySession.pendingOps }
    XCTAssertTrue(opsAfterReplay.isEmpty)
  }

  func testRealtimeTurnDoneSyncRetriesAfterTransientFailure() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockHTTP.self]
    let tokens = InMemoryTokenStore()
    tokens.write(Tokens(accessToken: "a", refreshToken: "r", userId: "u1"))
    let session = try await MainActor.run {
      try CloudSession(
        baseURL: URL(string: "https://cat.invalid")!,
        path: dir.appendingPathComponent("cloud.sqlite").path, tokens: tokens,
        session: URLSession(configuration: config))
    }
    var syncCalls = 0
    var delivered = false
    MockHTTP.route = { request in
      switch request.url!.path {
      case "/api/bootstrap":
        return (
          200,
          #"{"latestSeq":0,"members":[],"conversations":[],"diaries":[],"catDiaries":[],"soul":[],"snapshots":[]}"#
        )
      case "/api/sync":
        syncCalls += 1
        if syncCalls == 1 { return (503, #"{"error":"unavailable"}"#) }
        if delivered { return (200, "[]") }
        delivered = true
        return (
          200,
          #"[{"seq":1,"entity_type":"message","entity_id":"t1","op":"upsert","payload_json":"{\"id\":\"t1\",\"conversation_id\":\"dm\",\"sender_kind\":\"cat\",\"content\":\"好\",\"created_at\":1}"}]"#
        )
      default:
        return (200, "[]")
      }
    }
    try await session.receive(
      RealtimeEvent(
        type: "turn.done", turnId: "t1", messageId: nil, conversationId: "dm", content: nil,
        delta: nil, offset: nil, error: nil, intent: nil, members: nil, id: nil))
    var stored: JSONValue?
    for _ in 0..<60 {
      stored = await MainActor.run { session.snapshot?.rows["message"]?["t1"]?["content"] }
      if stored != nil { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    XCTAssertEqual(stored, .string("好"), "transient /sync failure after turn.done must be retried")
    XCTAssertGreaterThanOrEqual(syncCalls, 2)
  }

  func testDeletedDiaryNoLongerResolvesFromClientOpIndex() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = try LocalStore(path: dir.appendingPathComponent("cloud.sqlite").path)
    try await store.applySyncEvents([
      SyncEvent(
        seq: 1, entity_type: "diary", entity_id: "d1", op: "upsert",
        payload_json: #"{"id":"d1","client_op_id":"op-create","content":"x"}"#)
    ])
    let resolved = try await store.resolveDiaryCloudId(forCreateOpId: "op-create")
    XCTAssertEqual(resolved, "d1")
    try await store.applySyncEvents([
      SyncEvent(seq: 2, entity_type: "diary", entity_id: "d1", op: "delete", payload_json: "{}")
    ])
    let afterDelete = try await store.resolveDiaryCloudId(forCreateOpId: "op-create")
    XCTAssertNil(afterDelete)
  }
}
