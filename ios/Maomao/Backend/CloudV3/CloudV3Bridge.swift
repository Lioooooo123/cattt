import CatttCore
import Foundation

/// 由云端模式持有。网页重载沿用 YardWebController 已有的 sharedWorld 初始化路径。
@MainActor final class CloudV3Bridge {
  let baseURL: URL
  let endpointKey: String
  let session: CloudSession
  private weak var engine: WorldEngine?
  private var active = true
  var onChanged: (() -> Void)? {
    didSet { session.changed = active ? onChanged : nil }
  }
  init(baseURL: URL, databaseURL: URL, engine: WorldEngine?, slot: @escaping () -> String) throws
  {
    self.baseURL = baseURL
    self.endpointKey = CloudEndpointKey.canonical(baseURL)
    self.engine = engine
    session = try CloudSession(
      baseURL: baseURL, path: databaseURL.path,
      tokens: KeychainTokenStore(service: "Cattt.CloudV3", account: endpointKey))
    // 小院走引擎的共享模式：本机不再自主选目的地，只投影云端权威意图（与 v2 共享小院同一条路径）。
    session.projectYard = { [weak self, weak engine] intent in
      guard let self, self.active, let engine else { return }
      engine.applyCloudYard(
        place: intent.location.rawValue, activity: intent.activity, slot: slot(),
        weather: intent.weather == .rain ? "rain" : "clear", full: intent.waterLevel > 0,
        mood: intent.mood)
    }
  }
  private func enterSharedYard() {
    guard active, let engine, !engine.sharedMode else { return }
    // 邀请陪坐沿用 AppStore.inviteCloudV3Seat（长按地点牌菜单），这里不再挂 sharedActionRequested，免得一次操作发两次。
    engine.setSharedMode(true, reset: true)
  }
  private func leaveSharedYard() {
    guard let engine, engine.sharedMode else { return }
    engine.setSharedMode(false)
  }
  func invalidate() async {
    active = false
    onChanged = nil
    leaveSharedYard()
    await session.invalidate()
  }
  func migrateLegacyPendingOpsIfNeeded(from legacyURL: URL) async {
    guard let uid = session.currentUserId else { return }
    try? await session.store.migrateLegacyPendingOpsIfOwned(
      from: legacyURL.path, expectedUserId: uid)
  }
  func health() async throws -> HealthStatus { try await session.api.health() }
  func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws {
    try await session.login(credential, deviceId: deviceId, nickname: nickname)
  }
  /// Starts cached projection, initial refresh, and WebSocket realtime loop.
  /// Transient network / 503 errors still start the realtime reconnect loop so connectivity recovers automatically.
  func start() async throws {
    enterSharedYard()
    try await session.loadCached()
    do {
      try await session.refresh()
    } catch CloudError.forbidden {
      leaveSharedYard()
      throw CloudError.forbidden
    } catch CloudError.unauthorized {
      throw CloudError.unauthorized
    } catch {
      if active { try? await session.connect() }
      throw error
    }
    if active { try await session.connect() }
  }
  func refresh() async throws { try await session.refresh() }
  func createHousehold() async throws {
    _ = try await session.api.createHousehold()
    try await start()
  }
  func joinHousehold(code: String) async throws {
    _ = try await session.api.join(code: code)
    try await start()
  }
  func invite() async throws -> String { try await session.api.invite().code }
  func configureByok(
    provider: ByokProviderPreset, key: String, verify: Bool, baseUrl: String? = nil,
    smart: String? = nil, fast: String? = nil
  ) async throws -> String {
    try await session.api.configure(
      provider: provider, key: key, verify: verify, baseUrl: baseUrl, smart: smart, fast: fast
    ).keyMask
  }
  func loadOlderMessages(conversation: String, limit: Int = 50) async throws -> Int {
    try await session.loadOlderMessages(in: conversation, limit: limit)
  }
  func enqueueLocal(_ write: PendingWrite, clientOpId: String) async throws {
    try await session.enqueueLocal(write, clientOpId: clientOpId)
  }
  func syncQueued() async throws {
    try await session.syncQueued()
  }
  func sendMessage(_ content: String, conversation: String, clientOpId: String) async throws {
    try await session.enqueue(
      .message(conversation: conversation, content: content), clientOpId: clientOpId)
  }
  func retryPendingOp(_ clientOpId: String) async throws {
    try await session.retryPendingOp(clientOpId)
  }
  func discardPendingOp(_ clientOpId: String) async throws {
    try await session.discardPendingOp(clientOpId)
  }
  func cancelTurn(_ id: String) async throws { try await session.cancelTurn(id) }
  func act(_ action: CatttCore.YardAction) async throws { try await session.act(action) }
  func setScene(_ scene: CatttCore.Scene) async throws { try await session.setScene(scene) }
  func saveDiary(_ content: String, id: String?, date: String, catAllowed: Bool, clientOpId: String)
    async throws
  {
    try await session.enqueue(
      .diary(id: id, date: date, content: content, catAllowed: catAllowed), clientOpId: clientOpId)
  }
  func updateDiaryVisibility(
    cloudId: String?, pendingOpId: String?, date: String, content: String, catAllowed: Bool
  ) async throws {
    try await session.updateDiaryVisibility(
      cloudId: cloudId, pendingOpId: pendingOpId, date: date, content: content,
      catAllowed: catAllowed)
  }
  func disconnect(leaving: Bool, discardUnsynced: Bool = false) async throws {
    defer {
      if !session.signedIn {
        leaveSharedYard()
        active = false
      }
    }
    try await session.disconnect(leaving: leaving, discardUnsynced: discardUnsynced)
  }
}
