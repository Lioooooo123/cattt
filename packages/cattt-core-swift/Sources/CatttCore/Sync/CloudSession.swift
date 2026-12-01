import Foundation

@MainActor public final class CloudSession {
  public let api: CloudAPIClient, store: LocalStore, sync: SyncEngine, realtime: RealtimeClient
  public private(set) var signedIn: Bool
  public private(set) var stream = TurnStreamAccumulator()
  public var changed: (() -> Void)?
  public var projectYard: ((YardIntent) async throws -> Void)?
  public private(set) var snapshot: LocalSnapshot?
  public private(set) var yard: YardIntent?
  private var epoch = UUID()
  private var transitioning = false
  public init(
    baseURL: URL, path: String, tokens: TokenStore,
    session: URLSession = URLSession(configuration: .ephemeral)
  ) throws {
    signedIn = try tokens.read() != nil
    api = CloudAPIClient(auth: AuthClient(baseURL: baseURL, session: session, tokens: tokens))
    store = try LocalStore(path: path)
    sync = SyncEngine(api: api, store: store)
    realtime = RealtimeClient(api: api)
  }
  deinit {
    let connection = realtime
    Task { await connection.stop() }
  }
  public func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws
  {
    guard !signedIn, !transitioning else { throw CloudError.conflict }
    transitioning = true
    defer { transitioning = false }
    try await store.wipeAll()
    try await api.auth.login(credential, deviceId: deviceId, nickname: nickname)
    signedIn = true
    changed?()
  }
  public func connect() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    await realtime.start(
      onConnect: { [weak self] in
        guard let self else { throw CancellationError() }
        try await self.refresh()
      }, receive: { [weak self] event in try await self?.receive(event) })
  }
  public func loadCached() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    let cached = try await sync.coldStart()
    guard generation == epoch else { throw CancellationError() }
    snapshot = cached
    if let row = cached.rows["yard"]?["current"] {
      let intent = try JSONDecoder().decode(YardIntent.self, from: JSONEncoder().encode(row))
      yard = intent
      try await projectYard?(intent)
    }
    changed?()
  }
  private func updateSnapshot() async throws {
    let generation = epoch
    let cached = try await sync.coldStart()
    guard generation == epoch, !transitioning else { throw CancellationError() }
    snapshot = cached
  }
  public func refresh() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await sync.synchronize()
    try await updateSnapshot()
    let yard = try await api.yard()
    guard generation == epoch else { throw CancellationError() }
    try Task.checkCancellation()
    try await updateYard(yard.intent)
    changed?()
  }
  private func updateYard(_ intent: YardIntent) async throws {
    yard = intent
    try await store.cacheYard(intent)
    try await projectYard?(intent)
  }
  private func receive(_ event: RealtimeEvent) async throws {
    try stream.apply(event)
    if let intent = event.intent { try await updateYard(intent) }
    if ["workflow.published", "turn.done", "turn.cancelled", "turn.failed"].contains(event.type) {
      try await sync.synchronize()
      try await updateSnapshot()
    }
    changed?()
  }
  public func enqueue(_ write: PendingWrite, clientOpId: String = UUID().uuidString) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    try await store.enqueuePendingOp(write, clientOpId: clientOpId)
    try await sync.synchronize()
    try await updateSnapshot()
    changed?()
  }
  public func loadOlderMessages(in conversationId: String, limit: Int = 50) async throws -> Int {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let rows = snapshot?.rows["message"] ?? [:]
    let oldest = rows.compactMap { id, row -> (Int, String)? in
      guard row["conversation_id"] == .string(conversationId),
        case .int(let createdAt) = row["created_at"]
      else { return nil }
      return (createdAt, id)
    }.min { ($0.0, $0.1) < ($1.0, $1.1) }
    guard let beforeId = oldest?.1 else { return 0 }
    let count = try await sync.loadOlderMessages(
      in: conversationId, before: beforeId, limit: limit)
    if count > 0 {
      try await updateSnapshot()
      changed?()
    }
    return count
  }
  public func disconnect(leaving: Bool = false, discardUnsynced: Bool = false) async throws {
    guard !transitioning else { throw CloudError.conflict }
    transitioning = true
    defer { transitioning = false }
    if !leaving && !discardUnsynced {
      let pendingBefore = try await store.pendingOps()
      if !pendingBefore.isEmpty {
        try? await sync.synchronize()
        if !(try await store.pendingOps().isEmpty) { throw CloudError.unsyncedChanges }
      }
    }
    epoch = UUID()
    await realtime.stop()
    await sync.stop()
    if leaving {
      _ = try await api.leave()
      try await api.auth.clear()
    } else {
      do { try await api.auth.logout() } catch {
        let canClear = discardUnsynced ? true : (try await store.pendingOps().isEmpty)
        if canClear {
          try await clearLocal()
        }
        throw error
      }
    }
    try await clearLocal()
  }
  private func clearLocal() async throws {
    snapshot = nil
    yard = nil
    signedIn = false
    stream = TurnStreamAccumulator()
    try await store.wipeAll()
    changed?()
  }
}
