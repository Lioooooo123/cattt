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
    case "/api/auth/login": json = #"{"userId":"u","accessToken":"a","refreshToken":"r"}"#
    case "/api/households/invites": json = #"{"code":"CODE12"}"#
    case "/api/households/export": json = #"{"member":{"id":"u"}}"#
    case "/api/households/leave", "/api/auth/logout": json = #"{"ok":true}"#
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
}
