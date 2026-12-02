import Foundation

@MainActor public final class CloudSession {
  public let api: CloudAPIClient, store: LocalStore, sync: SyncEngine, realtime: RealtimeClient
  public private(set) var signedIn: Bool
  public private(set) var currentUserId: String?
  public private(set) var needsHousehold = false
  public private(set) var tickets: [TicketSummary] = []
  public private(set) var pendingOps: [PendingOp] = []
  public private(set) var exhaustedHistory: Set<String> = []
  public private(set) var stream = TurnStreamAccumulator()
  public var changed: (() -> Void)?
  public var projectYard: ((YardIntent) async throws -> Void)?
  public private(set) var snapshot: LocalSnapshot?
  public private(set) var yard: YardIntent?
  private var epoch = UUID()
  private var transitioning = false
  private var syncedUnknownTurns = Set<String>()

  public init(
    baseURL: URL, path: String, tokens: TokenStore,
    session: URLSession = URLSession(configuration: .ephemeral)
  ) throws {
    let saved = try tokens.read()
    signedIn = saved != nil
    currentUserId = saved?.userId
    api = CloudAPIClient(auth: AuthClient(baseURL: baseURL, session: session, tokens: tokens))
    store = try LocalStore(path: path)
    sync = SyncEngine(api: api, store: store)
    realtime = RealtimeClient(api: api)
  }

  public var primaryConversationId: String? {
    let rooms = snapshot?.rows["conversation"] ?? [:]
    let sorted = rooms.keys.sorted()
    if let dm = sorted.first(where: { rooms[$0]?["kind"] == .string("dm") }) { return dm }
    if let group = sorted.first(where: { rooms[$0]?["kind"] == .string("group") }) { return group }
    return sorted.first
  }

  public func hasMoreHistory(in conversationId: String) -> Bool {
    !exhaustedHistory.contains(conversationId)
  }

  deinit {
    let connection = realtime
    Task { await connection.stop() }
  }

  public func invalidate() async {
    epoch = UUID()
    changed = nil
    projectYard = nil
    await api.auth.invalidate()
    await realtime.stop()
    await sync.stop()
  }

  public func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws
  {
    guard !signedIn, !transitioning else { throw CloudError.conflict }
    transitioning = true
    defer { transitioning = false }
    epoch = UUID()
    await realtime.stop()
    await sync.stop()
    await sync.resetPaging()
    try await store.wipeAll()
    try await api.auth.login(credential, deviceId: deviceId, nickname: nickname)
    let userId = try? await api.auth.current().userId
    currentUserId = userId
    try await store.setOwnerUserId(userId)
    signedIn = true
    needsHousehold = false
    snapshot = nil
    yard = nil
    tickets = []
    pendingOps = []
    exhaustedHistory = []
    syncedUnknownTurns = []
    stream = TurnStreamAccumulator()
    changed?()
  }

  public func connect() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    await realtime.start(
      onConnect: { [weak self] in
        guard let self else { throw CancellationError() }
        guard self.isActive(generation) else { throw CancellationError() }
        try await self.refresh()
      },
      receive: { [weak self] event in
        guard let self else { throw CancellationError() }
        guard self.isActive(generation) else { throw CancellationError() }
        try await self.receive(event)
      })
  }

  private func isActive(_ generation: UUID) -> Bool {
    generation == epoch && signedIn && !transitioning
  }

  private func ensureCacheOwnership() async throws {
    let tokenUserId = try await api.auth.current().userId
    if let currentUserId, let tokenUserId, tokenUserId != currentUserId {
      throw CloudError.unauthorized
    }
    if currentUserId == nil, let tokenUserId {
      currentUserId = tokenUserId
    }
    let storedOwner = try await store.ownerUserId()
    if let currentUserId, let storedOwner, storedOwner != currentUserId {
      await sync.resetPaging()
      try await store.wipeAll()
      try await store.setOwnerUserId(currentUserId)
    } else if let currentUserId, storedOwner == nil {
      // Legacy unowned DB: if records exist without verified owner, wipe before publishing.
      let existing = try await store.snapshot()
      if !existing.rows.isEmpty {
        await sync.resetPaging()
        try await store.wipeAll()
      }
      try await store.setOwnerUserId(currentUserId)
    }
  }

  public func loadCached() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await ensureCacheOwnership()
    let cached = try await sync.coldStart()
    let ops = try await store.pendingOps(includeFailed: true)
    guard isActive(generation) else { throw CancellationError() }
    snapshot = cached
    pendingOps = ops
    if let row = cached.rows["yard"]?["current"] {
      let intent = try JSONDecoder().decode(YardIntent.self, from: JSONEncoder().encode(row))
      yard = intent
      try await projectYard?(intent)
    }
    changed?()
  }

  private func updateSnapshot(_ generation: UUID) async throws {
    let cached = try await sync.coldStart()
    let ops = try await store.pendingOps(includeFailed: true)
    guard isActive(generation) else { throw CancellationError() }
    snapshot = cached
    pendingOps = ops
  }

  public func refresh() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await ensureCacheOwnership()
    do {
      try await sync.synchronize()
    } catch CloudError.forbidden {
      guard isActive(generation) else { throw CancellationError() }
      needsHousehold = true
      changed?()
      throw CloudError.forbidden
    } catch {
      try? await updateSnapshot(generation)
      changed?()
      throw error
    }
    guard isActive(generation) else { throw CancellationError() }
    needsHousehold = false
    try await updateSnapshot(generation)
    let yardState = try await api.yard()
    guard isActive(generation) else { throw CancellationError() }
    try Task.checkCancellation()
    try await updateYard(yardState.intent, generation: generation)
    changed?()
  }

  private func updateYard(_ intent: YardIntent, generation: UUID) async throws {
    guard isActive(generation) else { throw CancellationError() }
    yard = intent
    try await store.cacheYard(intent)
    guard isActive(generation) else { throw CancellationError() }
    try await projectYard?(intent)
  }

  private func receive(_ event: RealtimeEvent) async throws {
    let generation = epoch
    guard isActive(generation) else { return }
    try stream.apply(event)
    if let intent = event.intent { try await updateYard(intent, generation: generation) }
    if let turnId = event.turnId,
      snapshot?.rows["message"]?[turnId] == nil,
      ["turn.delta", "turn.snapshot"].contains(event.type),
      syncedUnknownTurns.insert(turnId).inserted
    {
      try? await sync.synchronize()
      try? await updateSnapshot(generation)
    }
    if ["workflow.published", "turn.done", "turn.cancelled", "turn.failed"].contains(event.type) {
      try await sync.synchronize()
      try await updateSnapshot(generation)
    }
    guard isActive(generation) else { return }
    changed?()
  }

  public func act(_ action: YardAction) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    let intent = try await api.act(action)
    guard isActive(generation) else { throw CancellationError() }
    try await updateYard(intent, generation: generation)
    changed?()
  }

  public func cancelTurn(_ id: String) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    _ = try await api.cancelTurn(id)
    guard isActive(generation) else { throw CancellationError() }
  }

  public func setScene(_ scene: Scene) async throws {
    guard signedIn, !transitioning else { return }
    try await realtime.setScene(scene)
  }

  public func refreshTickets() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    let list = try await api.tickets()
    guard isActive(generation) else { throw CancellationError() }
    tickets = list
    changed?()
  }

  @discardableResult
  public func createReminder(conversationId: String, content: String, dueAt: Int) async throws
    -> TicketCreated
  {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    let created = try await api.createTicket(
      kind: "reminder", target: conversationId, content: content, dueAt: dueAt)
    guard isActive(generation) else { throw CancellationError() }
    if let updated = try? await api.tickets(), isActive(generation) { tickets = updated }
    changed?()
    return created
  }

  public func supplementTicket(_ id: String, content: String) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    _ = try await api.supplement(id, content: content)
    guard isActive(generation) else { throw CancellationError() }
    if let updated = try? await api.tickets(), isActive(generation) { tickets = updated }
    changed?()
  }

  public func cancelTicket(_ id: String) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    _ = try await api.cancelTicket(id)
    guard isActive(generation) else { throw CancellationError() }
    if let updated = try? await api.tickets(), isActive(generation) { tickets = updated }
    changed?()
  }

  /// Persists the pending write durably in SQLite before attempting network sync.
  /// Callers can clear UI drafts strictly after this method succeeds.
  public func enqueueLocal(_ write: PendingWrite, clientOpId: String = UUID().uuidString)
    async throws
  {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    try await ensureCacheOwnership()
    try await store.enqueuePendingOp(write, clientOpId: clientOpId)
    pendingOps = try await store.pendingOps(includeFailed: true)
    changed?()
  }

  /// Synchronizes queued writes and updates the local snapshot.
  public func syncQueued() async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await ensureCacheOwnership()
    do {
      try await sync.synchronize()
    } catch {
      if isActive(generation) {
        try? await updateSnapshot(generation)
        changed?()
      }
      throw error
    }
    try await updateSnapshot(generation)
    changed?()
  }

  /// Persists the pending write immediately with a stable `clientOpId`, notifies observers so
  /// optimistic UI appears even while offline, then attempts synchronization.
  public func enqueue(_ write: PendingWrite, clientOpId: String = UUID().uuidString) async throws {
    try await enqueueLocal(write, clientOpId: clientOpId)
    try await syncQueued()
  }

  /// Updates visibility for either a confirmed cloud diary (`cloudId != nil`) or an offline/in-flight
  /// pending new diary (`pendingOpId != nil`). Undispatched creates are updated in-place; once a
  /// create op has been dispatched over HTTP, its `client_op_id` and payload stay immutable and a
  /// separate durable follow-up mutation is queued and promoted once the server returns the cloud ID.
  public func updateDiaryVisibility(
    cloudId: String?, pendingOpId: String?, date: String, content: String, catAllowed: Bool
  ) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await ensureCacheOwnership()
    if let pendingOpId, cloudId == nil {
      let updatedInPlace = try await store.updatePendingOpIfUndispatched(
        pendingOpId,
        write: .diary(id: nil, date: date, content: content, catAllowed: catAllowed))
      if updatedInPlace {
        pendingOps = try await store.pendingOps(includeFailed: true)
        changed?()
        try await syncQueued()
        return
      }
      if let resolvedId = try await store.resolveDiaryCloudId(forCreateOpId: pendingOpId) {
        try await enqueue(
          .diary(id: resolvedId, date: date, content: content, catAllowed: catAllowed))
        return
      }
      if try await store.pendingOpExists(pendingOpId) {
        try await store.enqueueOrUpdateDiaryFollowUp(
          createOpId: pendingOpId, date: date, content: content, catAllowed: catAllowed)
        pendingOps = try await store.pendingOps(includeFailed: true)
        changed?()
        try await syncQueued()
        return
      }
      // The original pending op finished uploading concurrently: reconcile server cloudId by client_op_id.
      try? await sync.synchronize()
      try await updateSnapshot(generation)
      if let matchedId = try await store.resolveDiaryCloudId(forCreateOpId: pendingOpId) {
        try await enqueue(
          .diary(id: matchedId, date: date, content: content, catAllowed: catAllowed))
        return
      }
      throw CloudError.conflict
    }
    guard let cloudId else { throw CloudError.conflict }
    try await enqueue(.diary(id: cloudId, date: date, content: content, catAllowed: catAllowed))
  }

  public func retryPendingOp(_ clientOpId: String) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await store.retryPendingOp(clientOpId)
    pendingOps = try await store.pendingOps(includeFailed: true)
    changed?()
    try await sync.synchronize()
    try await updateSnapshot(generation)
    changed?()
  }

  public func discardPendingOp(_ clientOpId: String) async throws {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    try await store.removePendingOp(clientOpId)
    try await updateSnapshot(generation)
    changed?()
  }

  public func loadOlderMessages(in conversationId: String, limit: Int = 50) async throws -> Int {
    guard signedIn, !transitioning else { throw CloudError.unauthorized }
    let generation = epoch
    let beforeId: String?
    if let serverAnchor = try await sync.oldestAnchor(for: conversationId) {
      beforeId = serverAnchor
    } else {
      let rows = snapshot?.rows["message"] ?? [:]
      beforeId = rows.compactMap { id, row -> (Int, String)? in
        guard row["conversation_id"] == .string(conversationId),
          case .int(let createdAt) = row["created_at"]
        else { return nil }
        return (createdAt, id)
      }.min { ($0.0, $0.1) < ($1.0, $1.1) }?.1
    }
    guard let beforeId else {
      exhaustedHistory.insert(conversationId)
      return 0
    }
    let count = try await sync.loadOlderMessages(
      in: conversationId, before: beforeId, limit: limit)
    guard isActive(generation) else { throw CancellationError() }
    if count < limit { exhaustedHistory.insert(conversationId) }
    if count > 0 {
      try await updateSnapshot(generation)
      changed?()
    }
    return count
  }

  public func disconnect(leaving: Bool = false, discardUnsynced: Bool = false) async throws {
    guard !transitioning else { throw CloudError.conflict }
    transitioning = true
    defer { transitioning = false }
    if !leaving && !discardUnsynced {
      let retryable = try await store.pendingOps(includeFailed: false)
      if !retryable.isEmpty {
        try? await sync.synchronize()
      }
      let remaining = try await store.pendingOps(includeFailed: true)
      if !remaining.isEmpty {
        pendingOps = remaining
        changed?()
        throw CloudError.unsyncedChanges
      }
    }
    epoch = UUID()
    await realtime.stop()
    await sync.stop()
    await sync.resetPaging()
    if leaving {
      _ = try await api.leave()
      try await api.auth.clear()
    } else {
      do { try await api.auth.logout() } catch {
        let canClear = discardUnsynced ? true : (try await store.pendingOps(includeFailed: true).isEmpty)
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
    tickets = []
    pendingOps = []
    exhaustedHistory = []
    syncedUnknownTurns = []
    signedIn = false
    currentUserId = nil
    needsHousehold = false
    stream = TurnStreamAccumulator()
    try await store.wipeAll()
    changed?()
  }
}
