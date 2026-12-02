import Foundation

public actor SyncEngine {
  public let store: LocalStore
  private let api: CloudAPIClient
  private var flight: Task<Void, Error>?
  private var anotherPass = false

  public init(api: CloudAPIClient, store: LocalStore) {
    self.api = api
    self.store = store
  }
  public func coldStart() async throws -> LocalSnapshot { try await store.snapshot() }
  public func oldestAnchor(for conversationId: String) async throws -> String? {
    try await store.oldestMessageAnchor(for: conversationId)
  }
  public func resetPaging() async { try? await store.clearOldestMessageAnchors() }

  public func synchronize() async throws {
    if let flight {
      anotherPass = true
      return try await flight.value
    }
    let task = Task {
      defer { flight = nil }
      repeat {
        anotherPass = false
        try await runPass()
      } while anotherPass
    }
    flight = task
    try await task.value
  }

  private static func isPermanentWriteRejection(_ error: Error) -> CloudError? {
    guard let cloud = error as? CloudError else { return nil }
    switch cloud {
    case .invalid, .forbidden, .conflict, .capacity: return cloud
    default: return nil
    }
  }

  private func runPass() async throws {
    if try await store.cursor() == nil {
      let bootstrap = try await api.bootstrap()
      var messages: [Row] = []
      var anchors: [(String, String)] = []
      for conversation in bootstrap.conversations {
        guard case .string(let id) = conversation["id"] else { throw CloudError.invalid }
        let page = try await api.messages(in: id)
        if case .string(let firstId) = page.first?["id"] { anchors.append((id, firstId)) }
        messages += page
      }
      try await store.applyBootstrap(bootstrap, messages: messages)
      for (convId, firstId) in anchors {
        try await store.setOldestMessageAnchor(firstId, for: convId)
      }
    }
    try await catchUp()
    let queuedIds = try await store.pendingOps(includeFailed: false).map(\.clientOpId)
    var dispatchedAny = false
    for opId in queuedIds {
      try Task.checkCancellation()
      guard let claimed = try await store.claimPendingOpForDispatch(opId) else { continue }
      let op = claimed.op
      do {
        switch op.write {
        case .message(let conversation, let content):
          let sent = try await api.send(
            in: conversation, content: content, clientOpId: op.clientOpId)
          try await store.confirmSentMessage(
            op.clientOpId, userMessage: sent.userMessage, assistantMessage: sent.assistantMessage)
          dispatchedAny = true
        case .diary(let id, let date, let content, let allowed):
          let saved = try await api.saveDiary(
            id: id, date: date, content: content, catAllowed: allowed, clientOpId: op.clientOpId)
          let promoted = try await store.confirmSavedDiary(
            op.clientOpId, id: saved.id, diary: saved.diary, date: date, content: content,
            catAllowed: allowed, isCreate: id == nil)
          dispatchedAny = true
          if promoted { anotherPass = true }
        case .diaryFollowUp(_, let date, let content, let allowed):
          guard let resolvedId = claimed.resolvedDiaryId else { continue }
          let saved = try await api.saveDiary(
            id: resolvedId, date: date, content: content, catAllowed: allowed,
            clientOpId: op.clientOpId)
          let promoted = try await store.confirmSavedDiary(
            op.clientOpId, id: saved.id, diary: saved.diary, date: date, content: content,
            catAllowed: allowed, isCreate: false)
          dispatchedAny = true
          if promoted { anotherPass = true }
        }
      } catch {
        if let permanent = Self.isPermanentWriteRejection(error) {
          try await store.markPendingOpFailed(op.clientOpId, reason: permanent)
          continue
        }
        throw error
      }
    }
    if dispatchedAny {
      try await catchUp()
    }
  }

  private func catchUp() async throws {
    while true {
      try Task.checkCancellation()
      let seq = try await store.cursor() ?? 0
      let events = try await api.sync(after: seq)
      guard !events.isEmpty else { return }
      guard let last = events.last, last.seq > seq else { throw CloudError.invalid }
      try await store.applySyncEvents(events)
    }
  }

  public func loadOlderMessages(in conversationId: String, before messageId: String, limit: Int = 50)
    async throws -> Int
  {
    let older = try await api.messages(in: conversationId, limit: limit, before: messageId)
    if !older.isEmpty { try await store.upsertMessages(older) }
    if case .string(let firstId) = older.first?["id"] {
      try await store.setOldestMessageAnchor(firstId, for: conversationId)
    }
    return older.count
  }

  public func stop() async {
    flight?.cancel()
    _ = await flight?.result
  }
}
