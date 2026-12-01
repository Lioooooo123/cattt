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
  private func runPass() async throws {
    if try await store.cursor() == nil {
      let bootstrap = try await api.bootstrap()
      var messages: [Row] = []
      for conversation in bootstrap.conversations {
        guard case .string(let id) = conversation["id"] else { throw CloudError.invalid }
        messages += try await api.messages(in: id)
      }
      try await store.applyBootstrap(bootstrap, messages: messages)
    }
    try await catchUp()
    for op in try await store.pendingOps() {
      try Task.checkCancellation()
      switch op.write {
      case .message(let conversation, let content):
        _ = try await api.send(in: conversation, content: content, clientOpId: op.clientOpId)
      case .diary(let id, let date, let content, let allowed):
        _ = try await api.saveDiary(
          id: id, date: date, content: content, catAllowed: allowed, clientOpId: op.clientOpId)
      }
      try await store.removePendingOp(op.clientOpId)
    }
    try await catchUp()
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
    return older.count
  }
  public func stop() async {
    flight?.cancel()
    _ = await flight?.result
  }
}
