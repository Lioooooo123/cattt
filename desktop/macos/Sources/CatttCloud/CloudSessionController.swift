import CatttCore
import SwiftUI
import UserNotifications

@MainActor public final class CloudSessionController: ObservableObject {
  public let baseURL: URL
  public let endpointKey: String
  public let session: CloudSession
  public var snapshot: LocalSnapshot? { session.snapshot }
  public var yard: YardIntent? { session.yard }
  public var onlineMembers: [PresenceMember] { session.stream.members }
  public var tickets: [TicketSummary] { session.tickets }
  public var pendingOps: [PendingOp] { session.pendingOps }
  public var needsHousehold: Bool { session.needsHousehold }
  public var currentUserId: String? { session.currentUserId }
  public var primaryConversationId: String? { session.primaryConversationId }
  @Published public private(set) var inviteCode = ""
  @Published public private(set) var configuredProvider: ByokProviderPreset?
  @Published public private(set) var keyMask: String?
  @Published public private(set) var usage: UsageSummary?
  @Published public private(set) var healthStatus = ""
  @Published public private(set) var legacyPendingOps: [PendingOp] = []
  private var legacyPath: String?
  private var cachedDataVersion: UInt64 = .max
  private var cachedRoomsValue: [(id: String, title: String, isGroup: Bool)] = []
  private var cachedDiariesValue: [CloudProjectedDiary] = []
  private var cachedMessagesKey: (convId: String, dataVersion: UInt64, streamVersion: UInt64)?
  private var cachedMessagesValue: [CloudProjectedMessage] = []
  private var hasAttemptedAutoBootstrap = false
  public var signedIn: Bool { session.signedIn }
  public init(
    baseURL: URL, path: String, tokens: TokenStore,
    transport: URLSession? = nil
  )
    throws
  {
    self.baseURL = baseURL
    self.endpointKey = CloudEndpointKey.canonical(baseURL)
    session = try CloudSession(baseURL: baseURL, path: path, tokens: tokens, session: transport)
    session.onWorkflowPublished = { id in
      guard Bundle.main.bundleIdentifier != nil, Bundle.main.bundleURL.pathExtension == "app",
            NSApp?.isActive == false else { return }
      let content = UNMutableNotificationContent()
      content.title = "团子"
      content.body = "小院里有一条新消息"
      let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
      Task { try? await UNUserNotificationCenter.current().add(request) }
    }
    session.changed = { [weak self] in self?.objectWillChange.send() }
  }
  public var rooms: [(id: String, title: String, isGroup: Bool)] {
    refreshDataCachesIfNeeded()
    return cachedRoomsValue
  }
  public var diaries: [CloudProjectedDiary] {
    refreshDataCachesIfNeeded()
    return cachedDiariesValue
  }
  public func messages(in conversationId: String) -> [CloudProjectedMessage] {
    guard !conversationId.isEmpty else { return [] }
    let key = (conversationId, session.dataVersion, session.streamVersion)
    if let cachedMessagesKey, cachedMessagesKey == key {
      return cachedMessagesValue
    }
    let projected = CloudProjection.messages(
      in: conversationId,
      snapshot: session.snapshot,
      stream: session.stream,
      pendingOps: session.pendingOps,
      currentUserId: session.currentUserId
    )
    cachedMessagesKey = key
    cachedMessagesValue = projected
    return projected
  }
  private func refreshDataCachesIfNeeded() {
    let version = session.dataVersion
    guard version != cachedDataVersion else { return }
    cachedDataVersion = version
    cachedRoomsValue = CloudProjection.conversations(from: session.snapshot)
    cachedDiariesValue = CloudProjection.diaries(
      snapshot: session.snapshot,
      pendingOps: session.pendingOps
    )
  }
  public func invalidate() async { await session.invalidate() }
  public func inspectLegacyPendingOps(at path: String) {
    legacyPath = path
    legacyPendingOps = (try? LocalStore.inspectUnownedLegacyPendingOps(at: path)) ?? []
  }
  public func inspectLegacyPendingOpsAsync(at path: String) async {
    legacyPath = path
    let ops = await Task.detached(priority: .utility) {
      (try? LocalStore.inspectUnownedLegacyPendingOps(at: path)) ?? []
    }.value
    legacyPendingOps = ops
  }
  /// 已登录冷启动自动载入缓存、连接实时同步并静默读取模型密钥状态，消除重启空白页。
  public func autoBootstrapIfNeeded() async throws {
    guard signedIn, !hasAttemptedAutoBootstrap else { return }
    hasAttemptedAutoBootstrap = true
    try await openYard()
    try? await loadBilling()
  }
  public func exportLegacyPendingOpsData() throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    return try encoder.encode(legacyPendingOps)
  }
  public func clearLegacyPendingOps() throws {
    guard let legacyPath else { return }
    let ids = legacyPendingOps.map(\.clientOpId)
    _ = try LocalStore.clearLegacyPendingOps(at: legacyPath, expectedClientOpIds: ids)
    legacyPendingOps = (try? LocalStore.inspectUnownedLegacyPendingOps(at: legacyPath)) ?? []
  }
  public func migrateLegacyPendingOpsIfNeeded(from legacyPath: String) async {
    self.legacyPath = legacyPath
    if let uid = session.currentUserId {
      try? await session.store.migrateLegacyPendingOpsIfOwned(
        from: legacyPath, expectedUserId: uid)
    }
    legacyPendingOps = (try? LocalStore.inspectUnownedLegacyPendingOps(at: legacyPath)) ?? []
  }
  public func probeHealth() async throws -> HealthStatus {
    let status = try await session.api.health()
    healthStatus = status.ok ? "云端在线（\(status.service)）" : "云端响应异常"
    return status
  }
  public func appleNonce() async throws -> AppleNonce {
    try await session.api.auth.appleNonce()
  }
  public func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws
  {
    try await session.login(credential, deviceId: deviceId, nickname: nickname)
  }
  public func openYard() async throws {
    try await session.loadCached()
    do {
      try await session.refresh()
    } catch CloudError.forbidden {
      throw CloudError.forbidden
    } catch CloudError.unauthorized {
      throw CloudError.unauthorized
    } catch {
      try? await session.connect()
      throw error
    }
    try await session.connect()
    if Bundle.main.bundleIdentifier != nil, Bundle.main.bundleURL.pathExtension == "app" {
      _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
    }
    try? await session.refreshTickets()
  }
  public func create() async throws {
    _ = try await session.api.createHousehold()
    try await openYard()
  }
  public func join(_ code: String) async throws {
    _ = try await session.api.join(code: code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased())
    try await openYard()
  }
  public func invite() async throws { inviteCode = try await session.api.invite().code }
  public func queueMessage(
    _ content: String, in conversationId: String, clientOpId: String = UUID().uuidString
  ) async throws {
    try await session.enqueueLocal(
      .message(conversation: conversationId, content: content), clientOpId: clientOpId)
  }
  public func queueDiary(
    _ content: String, id: String? = nil, date: String, catAllowed: Bool,
    clientOpId: String = UUID().uuidString
  ) async throws {
    try await session.enqueueLocal(
      .diary(id: id, date: date, content: content, catAllowed: catAllowed), clientOpId: clientOpId)
  }
  public func syncQueued() async throws { try await session.syncQueued() }
  public func sendMessage(_ content: String, in conversationId: String, clientOpId: String = UUID().uuidString)
    async throws
  {
    try await session.enqueue(.message(conversation: conversationId, content: content), clientOpId: clientOpId)
  }
  public func retryPendingOp(_ clientOpId: String) async throws {
    try await session.retryPendingOp(clientOpId)
  }
  public func discardPendingOp(_ clientOpId: String) async throws {
    try await session.discardPendingOp(clientOpId)
  }
  public func cancelTurn(_ id: String) async throws { try await session.cancelTurn(id) }
  public func saveDiary(
    _ content: String, id: String? = nil, date: String, catAllowed: Bool,
    clientOpId: String = UUID().uuidString
  ) async throws {
    try await session.enqueue(
      .diary(id: id, date: date, content: content, catAllowed: catAllowed), clientOpId: clientOpId)
  }
  public func updateDiaryVisibility(
    cloudId: String?, pendingOpId: String?, date: String, content: String, catAllowed: Bool
  ) async throws {
    try await session.updateDiaryVisibility(
      cloudId: cloudId, pendingOpId: pendingOpId, date: date, content: content,
      catAllowed: catAllowed)
  }
  public func act(_ action: YardAction) async throws { try await session.act(action) }
  public func setScene(_ scene: CatttCore.Scene) async throws { try await session.setScene(scene) }
  public func refreshTickets() async throws { try await session.refreshTickets() }
  @discardableResult
  public func createReminder(in conversationId: String, content: String, dueAt: Int) async throws
    -> TicketCreated
  {
    try await session.createReminder(conversationId: conversationId, content: content, dueAt: dueAt)
  }
  public func supplementTicket(_ id: String, content: String) async throws {
    try await session.supplementTicket(id, content: content)
  }
  public func cancelTicket(_ id: String) async throws { try await session.cancelTicket(id) }
  public func configure(
    _ provider: ByokProviderPreset, key: String, verify: Bool, baseUrl: String? = nil,
    smart: String? = nil, fast: String? = nil
  ) async throws {
    keyMask = try await session.api.configure(
      provider: provider, key: key, verify: verify, baseUrl: baseUrl, smart: smart, fast: fast
    ).keyMask
    configuredProvider = provider
  }
  public func loadBilling() async throws {
    let config = try await session.api.byok()
    keyMask = config?.keyMask
    configuredProvider = config.flatMap { ByokProviderPreset(rawValue: $0.provider) }
    usage = try await session.api.usage()
  }
  public func exportPersonal() async throws -> Data {
    let payload = try await session.api.exportPersonal()
    return try await Task.detached(priority: .userInitiated) {
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      return try encoder.encode(payload)
    }.value
  }
  public func hasMoreHistory(in conversationId: String) -> Bool {
    session.hasMoreHistory(in: conversationId)
  }
  public func loadOlderMessages(in conversationId: String, limit: Int = 50) async throws -> Int {
    try await session.loadOlderMessages(in: conversationId, limit: limit)
  }
  public func disconnect(leaving: Bool = false, discardUnsynced: Bool = false) async throws {
    defer {
      if !signedIn {
        inviteCode = ""
        configuredProvider = nil
        keyMask = nil
        usage = nil
      }
    }
    try await session.disconnect(leaving: leaving, discardUnsynced: discardUnsynced)
  }
}
