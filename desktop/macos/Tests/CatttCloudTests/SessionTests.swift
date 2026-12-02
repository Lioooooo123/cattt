import CatttCore
import XCTest

@testable import CatttCloud

final class SessionTests: XCTestCase {
  @MainActor func testColdStart() throws {
    let session = try CloudSessionController(
      baseURL: URL(string: "https://cat.invalid")!, path: ":memory:", tokens: InMemoryTokenStore())
    XCTAssertFalse(session.signedIn)
  }
}

private final class SessionHTTP: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let json: String
    switch request.url!.path {
    case "/healthz": json = #"{"ok":true,"service":"cattt-edge"}"#
    case "/api/auth/login": json = #"{"userId":"u","accessToken":"a","refreshToken":"r"}"#
    case "/api/households/invites": json = #"{"code":"CODE12"}"#
    case "/api/households/export": json = #"{"member":{"id":"u"}}"#
    case "/api/households/leave", "/api/auth/logout": json = #"{"ok":true}"#
    case "/api/yard/action":
      json =
        #"{"action":"drink","since":1,"location":"pond","activity":"drink","mood":"calm","waterLevel":1,"weather":"sunny"}"#
    case "/api/tickets":
      json =
        request.httpMethod == "POST"
        ? #"{"id":"t1","runId":"r1"}"#
        : #"[{"id":"t1","kind":"reminder","status":"running","target_conversation_id":"dm","content":"喝水"}]"#
    case "/api/tickets/t1/cancel", "/api/turns/turn1/cancel": json = #"{"ok":true}"#
    default:
      client?.urlProtocol(self, didFailWithError: CloudError.invalid)
      return
    }
    client?.urlProtocol(
      self,
      didReceive: HTTPURLResponse(
        url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
      cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(json.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}

extension SessionTests {
  @MainActor func testLoginExportLeaveAndLogoutClearSession() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [SessionHTTP.self]
    let tokens = InMemoryTokenStore()
    let controller = try CloudSessionController(
      baseURL: URL(string: "https://cat.invalid")!, path: ":memory:", tokens: tokens,
      transport: URLSession(configuration: config))
    for leaving in [true, false] {
      try await controller.login(.emailToken("verified"), deviceId: "mac", nickname: "成员")
      XCTAssertTrue(controller.signedIn)
      try await controller.invite()
      XCTAssertEqual(controller.inviteCode, "CODE12")
      let personal = try await controller.exportPersonal()
      XCTAssertTrue(String(decoding: personal, as: UTF8.self).contains("member"))
      try await controller.session.store.enqueuePendingOp(
        .message(conversation: "dm", content: "私聊"))
      if leaving {
        try await controller.disconnect(leaving: true)
      } else {
        do {
          try await controller.disconnect(leaving: false)
          XCTFail("Expected unsyncedChanges")
        } catch let error as CloudError {
          XCTAssertEqual(error, .unsyncedChanges)
        }
        XCTAssertTrue(controller.signedIn)
        let kept = try await controller.session.store.pendingOps()
        XCTAssertEqual(kept.count, 1)
        try await controller.disconnect(leaving: false, discardUnsynced: true)
      }
      XCTAssertFalse(controller.signedIn)
      XCTAssertNil(tokens.read())
      XCTAssertEqual(controller.inviteCode, "")
      let pending = try await controller.session.store.pendingOps()
      XCTAssertTrue(pending.isEmpty)
    }
  }

  @MainActor func testHealthYardTicketsAndTurnCancel() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [SessionHTTP.self]
    let controller = try CloudSessionController(
      baseURL: URL(string: "https://cat.invalid")!, path: ":memory:", tokens: InMemoryTokenStore(),
      transport: URLSession(configuration: config))
    let status = try await controller.probeHealth()
    XCTAssertTrue(status.ok)
    XCTAssertEqual(status.service, "cattt-edge")
    try await controller.login(.email("a@local.test"), deviceId: "mac", nickname: "阿喵")
    XCTAssertEqual(controller.currentUserId, "u")
    try await controller.act(.pourWater)
    XCTAssertEqual(controller.yard?.location, .pond)
    _ = try await controller.createReminder(in: "dm", content: "喝水", dueAt: 1_800_000_000_000)
    XCTAssertEqual(controller.tickets.first?.id, "t1")
    try await controller.cancelTicket("t1")
    try await controller.cancelTurn("turn1")
  }
}
