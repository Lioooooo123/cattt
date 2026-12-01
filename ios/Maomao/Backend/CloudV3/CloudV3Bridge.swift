import CatttCore
import Foundation

/// 由云端模式持有。网页重载沿用 YardWebController 已有的 sharedWorld 初始化路径。
@MainActor final class CloudV3Bridge {
  let session: CloudSession
  private weak var yard: YardWebController?
  init(baseURL: URL, databaseURL: URL, yard: YardWebController?, slot: @escaping () -> String) throws
  {
    self.yard = yard
    session = try CloudSession(
      baseURL: baseURL, path: databaseURL.path,
      tokens: KeychainTokenStore(service: "Cattt.CloudV3", account: baseURL.absoluteString))
    session.projectYard = { [weak yard] intent in
      guard let yard else { return }
      let data = try JSONEncoder().encode(YardBridgeMapper.command(intent, slot: slot()))
      guard let command = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw CloudError.invalid
      }
      yard.sharedWorld = command
      if yard.surfaceReady { _ = try await yard.send(command) }
    }
  }
  func start() async throws {
    try await session.loadCached()
    try await session.connect()
  }
  func loadOlderMessages(conversation: String, limit: Int = 50) async throws -> Int {
    try await session.loadOlderMessages(in: conversation, limit: limit)
  }
  func sendMessage(_ content: String, conversation: String, clientOpId: String) async throws {
    try await session.enqueue(
      .message(conversation: conversation, content: content), clientOpId: clientOpId)
  }
  func saveDiary(_ content: String, id: String?, date: String, catAllowed: Bool, clientOpId: String)
    async throws
  {
    try await session.enqueue(
      .diary(id: id, date: date, content: content, catAllowed: catAllowed), clientOpId: clientOpId)
  }
  func disconnect(leaving: Bool, discardUnsynced: Bool = false) async throws {
    defer { if !session.signedIn { yard?.sharedWorld = nil } }
    try await session.disconnect(leaving: leaving, discardUnsynced: discardUnsynced)
  }
}
