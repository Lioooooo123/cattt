import Foundation
import SQLite3

public struct LocalSnapshot {
  public let seq: Int
  public let rows: [String: [String: Row]]
  public let ownerUserId: String?
  public init(seq: Int, rows: [String: [String: Row]], ownerUserId: String? = nil) {
    self.seq = seq
    self.rows = rows
    self.ownerUserId = ownerUserId
  }
}
public enum PendingWrite: Codable, Equatable {
  case message(conversation: String, content: String)
  case diary(id: String?, date: String, content: String, catAllowed: Bool)
  case diaryFollowUp(createOpId: String, date: String, content: String, catAllowed: Bool)
  var kind: String {
    switch self {
    case .message: return "message"
    case .diary: return "diary"
    case .diaryFollowUp: return "diary_followup"
    }
  }
}
public struct PendingOp: Codable, Equatable {
  public let clientOpId: String, write: PendingWrite, createdAt: Int, failedReason: CloudError?,
    dispatched: Bool
  public init(
    clientOpId: String, write: PendingWrite, createdAt: Int = 0, failedReason: CloudError? = nil,
    dispatched: Bool = false
  ) {
    self.clientOpId = clientOpId
    self.write = write
    self.createdAt = createdAt
    self.failedReason = failedReason
    self.dispatched = dispatched
  }
}

private final class Database {
  let db: OpaquePointer
  init(_ path: String) throws {
    var pointer: OpaquePointer?
    guard sqlite3_open(path, &pointer) == SQLITE_OK, let pointer else {
      sqlite3_close(pointer)
      throw CocoaError(.fileWriteUnknown)
    }
    db = pointer
    try run("PRAGMA busy_timeout=5000")
    try run("PRAGMA journal_mode=WAL")
    try run("PRAGMA synchronous=NORMAL")
    try run("PRAGMA secure_delete=ON")
    try run(
      "CREATE TABLE IF NOT EXISTS records(kind TEXT,id TEXT,json TEXT NOT NULL,PRIMARY KEY(kind,id))"
    )
    try run("CREATE TABLE IF NOT EXISTS cursor(seq INTEGER NOT NULL)")
    try run("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
    try run(
      "CREATE TABLE IF NOT EXISTS pending_ops(client_op_id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at INTEGER NOT NULL,failed_reason TEXT,dispatched INTEGER NOT NULL DEFAULT 0)"
    )
    _ = try? run("ALTER TABLE pending_ops ADD COLUMN failed_reason TEXT")
    _ = try? run("ALTER TABLE pending_ops ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0")
  }
  init(readOnly path: String) throws {
    var pointer: OpaquePointer?
    guard sqlite3_open_v2(path, &pointer, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let pointer else {
      sqlite3_close(pointer)
      throw CocoaError(.fileReadUnknown)
    }
    db = pointer
    _ = try? run("PRAGMA busy_timeout=2000")
  }
  deinit { sqlite3_close(db) }
  @discardableResult func run(_ sql: String, _ args: [String?] = []) throws -> [[String?]] {
    var stmt: OpaquePointer?
    func failure() -> NSError { NSError(domain: "SQLite", code: Int(sqlite3_errcode(db))) }
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw failure() }
    defer { sqlite3_finalize(stmt) }
    for (i, value) in args.enumerated() {
      let rc: Int32
      if let value {
        rc = sqlite3_bind_text(
          stmt, Int32(i + 1), value, Int32(value.utf8.count),
          unsafeBitCast(-1, to: sqlite3_destructor_type.self))
      } else {
        rc = sqlite3_bind_null(stmt, Int32(i + 1))
      }
      guard rc == SQLITE_OK else { throw failure() }
    }
    var result: [[String?]] = []
    while true {
      switch sqlite3_step(stmt) {
      case SQLITE_DONE: return result
      case SQLITE_ROW:
        result.append(
          (0..<sqlite3_column_count(stmt)).map { col in
            guard let ptr = sqlite3_column_text(stmt, col) else { return nil }
            return String(cString: ptr)
          })
      default: throw failure()
      }
    }
  }
  func transaction(_ work: () throws -> Void) throws {
    try run("BEGIN IMMEDIATE")
    do {
      try work()
      try run("COMMIT")
    } catch {
      _ = try? run("ROLLBACK")
      throw error
    }
  }
}

public actor LocalStore {
  private let database: Database
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()
  private var cachedRows: [String: [String: Row]]?
  private var cachedCursor: Int??
  private var cachedOwnerUserId: String??
  private var diaryIdByClientOp: [String: String] = [:]

  public init(path: String) throws { database = try Database(path) }

  private func invalidateCache() {
    cachedRows = nil
    cachedCursor = nil
    cachedOwnerUserId = nil
    diaryIdByClientOp = [:]
  }

  private func indexDiary(_ id: String, row: Row) {
    if case .string(let opId) = row["client_op_id"] {
      diaryIdByClientOp[opId] = id
    }
  }

  public func cursor() throws -> Int? {
    if let cachedCursor { return cachedCursor }
    let value = try database.run("SELECT seq FROM cursor").first.flatMap { $0[0].flatMap(Int.init) }
    cachedCursor = .some(value)
    return value
  }
  public func ownerUserId() throws -> String? {
    if let cachedOwnerUserId { return cachedOwnerUserId }
    let value = try database.run("SELECT value FROM meta WHERE key='owner_user_id'").first.flatMap {
      $0[0]
    }
    cachedOwnerUserId = .some(value)
    return value
  }
  public func setOwnerUserId(_ userId: String?) throws {
    if let userId, !userId.isEmpty {
      try database.run("INSERT OR REPLACE INTO meta VALUES('owner_user_id',?)", [userId])
      cachedOwnerUserId = .some(userId)
    } else {
      try database.run("DELETE FROM meta WHERE key='owner_user_id'")
      cachedOwnerUserId = .some(nil)
    }
  }
  public func oldestMessageAnchor(for conversationId: String) throws -> String? {
    try database.run("SELECT value FROM meta WHERE key=?", ["oldest_msg:" + conversationId]).first
      .flatMap { $0[0] }
  }
  public func setOldestMessageAnchor(_ messageId: String, for conversationId: String) throws {
    try database.run(
      "INSERT OR REPLACE INTO meta VALUES(?,?)", ["oldest_msg:" + conversationId, messageId])
  }
  public func clearOldestMessageAnchors() throws {
    try database.run("DELETE FROM meta WHERE key LIKE 'oldest_msg:%'")
  }
  private func setCursor(_ seq: Int) throws {
    let existing = try database.run("SELECT rowid FROM cursor LIMIT 1")
    if let rowid = existing.first?.first ?? nil {
      try database.run("UPDATE cursor SET seq=? WHERE rowid=?", [String(seq), rowid])
    } else {
      try database.run("INSERT INTO cursor VALUES(?)", [String(seq)])
    }
    cachedCursor = .some(seq)
  }
  public func snapshot() throws -> LocalSnapshot {
    if let cachedRows {
      return try LocalSnapshot(
        seq: cursor() ?? 0, rows: cachedRows, ownerUserId: ownerUserId())
    }
    var rows: [String: [String: Row]] = [:]
    var diaryIndex: [String: String] = [:]
    for r in try database.run("SELECT kind,id,json FROM records") {
      guard let kind = r[0], let id = r[1], let json = r[2] else { continue }
      let decoded = try decoder.decode(Row.self, from: Data(json.utf8))
      rows[kind, default: [:]][id] = decoded
      if kind == "diary", case .string(let opId) = decoded["client_op_id"] {
        diaryIndex[opId] = id
      }
    }
    cachedRows = rows
    diaryIdByClientOp = diaryIndex
    return try LocalSnapshot(seq: cursor() ?? 0, rows: rows, ownerUserId: ownerUserId())
  }
  private func put(_ kind: String, _ id: String, _ row: Row) throws {
    let json = String(decoding: try encoder.encode(row), as: UTF8.self)
    try database.run("INSERT OR REPLACE INTO records VALUES(?,?,?)", [kind, id, json])
  }
  private func putRaw(_ kind: String, _ id: String, rawJSON: String) throws {
    try database.run("INSERT OR REPLACE INTO records VALUES(?,?,?)", [kind, id, rawJSON])
  }
  public func cacheYard(_ intent: YardIntent) throws {
    let encoded = try encoder.encode(intent)
    let json = String(decoding: encoded, as: UTF8.self)
    try putRaw("yard", "current", rawJSON: json)
    if cachedRows != nil, let row = try? decoder.decode(Row.self, from: encoded) {
      cachedRows?["yard", default: [:]]["current"] = row
    }
  }
  public func applyBootstrap(_ b: Bootstrap, messages: [Row] = []) throws {
    var nextRows: [String: [String: Row]] = [:]
    var nextDiaryIndex: [String: String] = [:]
    do {
      try database.transaction {
        try database.run("DELETE FROM records")
        for (kind, list) in [
          ("member", b.members), ("conversation", b.conversations), ("diary", b.diaries),
          ("cat_diary", b.catDiaries), ("soul", b.soul), ("message", messages),
        ] {
          for row in list {
            guard case .string(let id) = row[kind == "soul" ? "key" : "id"] else {
              throw CloudError.invalid
            }
            try put(kind, id, row)
            nextRows[kind, default: [:]][id] = row
            if kind == "diary", case .string(let opId) = row["client_op_id"] {
              nextDiaryIndex[opId] = id
            }
          }
        }
        try setCursor(b.latestSeq)
      }
    } catch {
      invalidateCache()
      throw error
    }
    cachedRows = nextRows
    diaryIdByClientOp = nextDiaryIndex
    cachedCursor = .some(b.latestSeq)
  }
  public func upsertMessages(_ messages: [Row]) throws {
    var upserted: [(String, Row)] = []
    upserted.reserveCapacity(messages.count)
    do {
      try database.transaction {
        for row in messages {
          guard case .string(let id) = row["id"] else { throw CloudError.invalid }
          try put("message", id, row)
          upserted.append((id, row))
        }
      }
    } catch {
      invalidateCache()
      throw error
    }
    if cachedRows != nil {
      for (id, row) in upserted {
        cachedRows?["message", default: [:]][id] = row
      }
    }
  }
  public func applySyncEvents(_ events: [SyncEvent]) throws {
    enum Delta {
      case delete(String, String)
      case upsert(String, String, Row)
    }
    var deltas: [Delta] = []
    deltas.reserveCapacity(events.count)
    var finalSeq = 0
    do {
      try database.transaction {
        var seq = try cursor() ?? 0
        for e in events where e.seq > seq {
          if e.op == "delete" {
            try database.run(
              "DELETE FROM records WHERE kind=? AND id=?", [e.entity_type, e.entity_id])
            deltas.append(.delete(e.entity_type, e.entity_id))
          } else {
            guard e.op == "upsert" else { throw CloudError.invalid }
            let decoded = try decoder.decode(Row.self, from: Data(e.payload_json.utf8))
            try putRaw(e.entity_type, e.entity_id, rawJSON: e.payload_json)
            deltas.append(.upsert(e.entity_type, e.entity_id, decoded))
          }
          seq = e.seq
        }
        try setCursor(seq)
        finalSeq = seq
      }
    } catch {
      invalidateCache()
      throw error
    }
    cachedCursor = .some(finalSeq)
    for delta in deltas {
      switch delta {
      case .delete(let kind, let id):
        if cachedRows != nil {
          cachedRows?[kind]?.removeValue(forKey: id)
        }
        if kind == "diary" { diaryIdByClientOp = diaryIdByClientOp.filter { $0.value != id } }
      case .upsert(let kind, let id, let row):
        if cachedRows != nil {
          cachedRows?[kind, default: [:]][id] = row
        }
        if kind == "diary" { indexDiary(id, row: row) }
      }
    }
  }
  public func enqueuePendingOp(_ write: PendingWrite, clientOpId: String = UUID().uuidString) throws
  {
    let json = String(decoding: try encoder.encode(write), as: UTF8.self)
    try database.run(
      "INSERT INTO pending_ops(client_op_id,kind,payload_json,created_at,failed_reason,dispatched) VALUES(?,?,?,?,NULL,0) ON CONFLICT(client_op_id) DO NOTHING",
      [clientOpId, write.kind, json, String(Int(Date().timeIntervalSince1970 * 1000))])
  }
  public func pendingOps(includeFailed: Bool = false) throws -> [PendingOp] {
    let sql =
      includeFailed
      ? "SELECT client_op_id,payload_json,created_at,failed_reason,dispatched FROM pending_ops ORDER BY rowid"
      : "SELECT client_op_id,payload_json,created_at,failed_reason,dispatched FROM pending_ops WHERE failed_reason IS NULL ORDER BY rowid"
    return try database.run(sql).compactMap { row in
      guard let id = row[0], let json = row[1] else { return nil }
      let ts = row[2].flatMap(Int.init) ?? 0
      let reason = row[3].flatMap(CloudError.init(rawValue:))
      let dispatched = (row[4].flatMap(Int.init) ?? 0) != 0
      return try PendingOp(
        clientOpId: id, write: decoder.decode(PendingWrite.self, from: Data(json.utf8)),
        createdAt: ts, failedReason: reason, dispatched: dispatched)
    }
  }
  public func markPendingOpDispatched(_ id: String) throws {
    try database.run("UPDATE pending_ops SET dispatched=1 WHERE client_op_id=?", [id])
  }
  /// Atomically reads the latest retryable payload for `id` and marks it `dispatched=1` in one
  /// SQLite transaction so queued mutations behind an in-flight head op can never dispatch stale data.
  public func claimPendingOpForDispatch(_ id: String) throws -> (
    op: PendingOp, resolvedDiaryId: String?
  )? {
    var claimed: (PendingOp, String?)?
    try database.transaction {
      let rows = try database.run(
        "SELECT client_op_id,payload_json,created_at FROM pending_ops WHERE client_op_id=? AND failed_reason IS NULL",
        [id])
      guard let row = rows.first, let opId = row[0], let json = row[1] else { return }
      let ts = row[2].flatMap(Int.init) ?? 0
      let write = try decoder.decode(PendingWrite.self, from: Data(json.utf8))
      var resolvedDiaryId: String?
      if case .diaryFollowUp(let createOpId, _, _, _) = write {
        guard let cloudId = try resolveDiaryCloudId(forCreateOpId: createOpId) else { return }
        resolvedDiaryId = cloudId
      }
      try database.run("UPDATE pending_ops SET dispatched=1 WHERE client_op_id=?", [opId])
      claimed = (
        PendingOp(
          clientOpId: opId, write: write, createdAt: ts, failedReason: nil, dispatched: true),
        resolvedDiaryId
      )
    }
    return claimed
  }
  public func pendingOpExists(_ id: String) throws -> Bool {
    !(try database.run("SELECT 1 FROM pending_ops WHERE client_op_id=?", [id]).isEmpty)
  }
  /// Updates a pending op in-place ONLY if it has never been dispatched over the network.
  /// Once dispatched, `client_op_id` and its payload are immutable so server idempotency cannot drop edits.
  @discardableResult
  public func updatePendingOpIfUndispatched(_ id: String, write: PendingWrite) throws -> Bool {
    var updated = false
    try database.transaction {
      let rows = try database.run("SELECT dispatched FROM pending_ops WHERE client_op_id=?", [id])
      guard let first = rows.first, (first[0].flatMap(Int.init) ?? 0) == 0 else { return }
      let json = String(decoding: try encoder.encode(write), as: UTF8.self)
      try database.run(
        "UPDATE pending_ops SET kind=?,payload_json=?,failed_reason=NULL WHERE client_op_id=? AND dispatched=0",
        [write.kind, json, id])
      updated = true
    }
    return updated
  }
  /// Persists or updates an undispatched follow-up visibility mutation targeting an already-dispatched diary creation op.
  public func enqueueOrUpdateDiaryFollowUp(
    createOpId: String, date: String, content: String, catAllowed: Bool
  ) throws {
    let write = PendingWrite.diaryFollowUp(
      createOpId: createOpId, date: date, content: content, catAllowed: catAllowed)
    let json = String(decoding: try encoder.encode(write), as: UTF8.self)
    try database.transaction {
      let rows = try database.run(
        "SELECT client_op_id,payload_json FROM pending_ops WHERE kind='diary_followup' AND dispatched=0 ORDER BY rowid DESC"
      )
      for row in rows {
        guard let existingId = row[0], let raw = row[1],
          let decoded = try? decoder.decode(PendingWrite.self, from: Data(raw.utf8)),
          case .diaryFollowUp(let target, _, _, _) = decoded, target == createOpId
        else { continue }
        try database.run(
          "UPDATE pending_ops SET payload_json=?,failed_reason=NULL WHERE client_op_id=? AND dispatched=0",
          [json, existingId])
        return
      }
      try database.run(
        "INSERT INTO pending_ops(client_op_id,kind,payload_json,created_at,failed_reason,dispatched) VALUES(?,?,?,?,NULL,0)",
        [UUID().uuidString, write.kind, json, String(Int(Date().timeIntervalSince1970 * 1000))])
    }
  }
  public func resolveDiaryCloudId(forCreateOpId createOpId: String) throws -> String? {
    if let indexed = diaryIdByClientOp[createOpId] { return indexed }
    if let matched = try? database.run(
      "SELECT id FROM records WHERE kind='diary' AND json_extract(json, '$.client_op_id')=? LIMIT 1",
      [createOpId]
    ).first?.first ?? nil {
      diaryIdByClientOp[createOpId] = matched
      return matched
    }
    for row in try database.run("SELECT id,json FROM records WHERE kind='diary'") {
      guard let id = row[0], let raw = row[1],
        let decoded = try? decoder.decode(Row.self, from: Data(raw.utf8))
      else { continue }
      if decoded["client_op_id"] == .string(createOpId) {
        diaryIdByClientOp[createOpId] = id
        return id
      }
    }
    return nil
  }
  public func markPendingOpFailed(_ id: String, reason: CloudError) throws {
    try database.run(
      "UPDATE pending_ops SET failed_reason=? WHERE client_op_id=?", [reason.rawValue, id])
  }
  public func retryPendingOp(_ id: String) throws {
    try database.run("UPDATE pending_ops SET failed_reason=NULL WHERE client_op_id=?", [id])
  }
  public func removePendingOp(_ id: String) throws {
    try database.transaction {
      try database.run("DELETE FROM pending_ops WHERE client_op_id=?", [id])
      let followUps = try database.run(
        "SELECT client_op_id,payload_json FROM pending_ops WHERE kind='diary_followup'")
      for row in followUps {
        guard let followId = row[0], let raw = row[1],
          let decoded = try? decoder.decode(PendingWrite.self, from: Data(raw.utf8)),
          case .diaryFollowUp(let targetOpId, _, _, _) = decoded,
          targetOpId == id
        else { continue }
        try database.run("DELETE FROM pending_ops WHERE client_op_id=?", [followId])
      }
    }
  }
  /// Atomically stores confirmed server message rows and removes the matching pending op so
  /// a subsequent `/sync` failure can never hide an already-accepted message.
  public func confirmSentMessage(_ clientOpId: String, userMessage: Row, assistantMessage: Row)
    throws
  {
    do {
      try database.transaction {
        if case .string(let uid) = userMessage["id"] { try put("message", uid, userMessage) }
        if case .string(let aid) = assistantMessage["id"] { try put("message", aid, assistantMessage) }
        try database.run("DELETE FROM pending_ops WHERE client_op_id=?", [clientOpId])
      }
    } catch {
      invalidateCache()
      throw error
    }
    if cachedRows != nil {
      if case .string(let uid) = userMessage["id"] {
        cachedRows?["message", default: [:]][uid] = userMessage
      }
      if case .string(let aid) = assistantMessage["id"] {
        cachedRows?["message", default: [:]][aid] = assistantMessage
      }
    }
  }
  /// Atomically stores confirmed diary record, removes the matching pending op, and promotes any
  /// queued follow-up edits targeting `clientOpId` into normal diary update ops referencing `id`.
  /// Prefers the server's authoritative `diary` row when present so idempotent replays of stale
  /// creates or revokes never overwrite newer cross-device permissions in local SQLite.
  @discardableResult
  public func confirmSavedDiary(
    _ clientOpId: String, id: String, diary serverDiary: Row? = nil, date: String, content: String,
    catAllowed: Bool, isCreate: Bool = false
  ) throws -> Bool {
    let nowMs = Int(Date().timeIntervalSince1970 * 1000)
    var promotedFollowUps = false
    var writtenDiary: Row?
    do {
      try database.transaction {
        if let serverDiary {
          try put("diary", id, serverDiary)
          writtenDiary = serverDiary
        } else {
          let existingRaw = try database.run("SELECT json FROM records WHERE kind='diary' AND id=?", [id])
            .first.flatMap({ $0[0] })
          if !(isCreate && existingRaw != nil) {
            var existing =
              existingRaw.flatMap { try? decoder.decode(Row.self, from: Data($0.utf8)) } ?? [:]
            existing["id"] = .string(id)
            existing["date_key"] = .string(date)
            existing["content"] = .string(content)
            existing["cat_allowed"] = .int(catAllowed ? 1 : 0)
            existing["client_op_id"] = .string(clientOpId)
            if existing["created_at"] == nil { existing["created_at"] = .int(nowMs) }
            existing["updated_at"] = .int(nowMs)
            try put("diary", id, existing)
            writtenDiary = existing
          }
        }
        try database.run("DELETE FROM pending_ops WHERE client_op_id=?", [clientOpId])

        let followUps = try database.run(
          "SELECT client_op_id,payload_json FROM pending_ops WHERE kind='diary_followup' ORDER BY rowid"
        )
        for row in followUps {
          guard let followId = row[0], let raw = row[1],
            let decoded = try? decoder.decode(PendingWrite.self, from: Data(raw.utf8)),
            case .diaryFollowUp(let targetOpId, let fDate, let fContent, let fAllowed) = decoded,
            targetOpId == clientOpId
          else { continue }
          let promoted = PendingWrite.diary(
            id: id, date: fDate, content: fContent, catAllowed: fAllowed)
          let promotedJSON = String(decoding: try encoder.encode(promoted), as: UTF8.self)
          try database.run(
            "UPDATE pending_ops SET kind='diary',payload_json=?,failed_reason=NULL,dispatched=0 WHERE client_op_id=?",
            [promotedJSON, followId])
          promotedFollowUps = true
        }
      }
    } catch {
      invalidateCache()
      throw error
    }
    if let writtenDiary {
      if cachedRows != nil {
        cachedRows?["diary", default: [:]][id] = writtenDiary
      }
      indexDiary(id, row: writtenDiary)
    }
    return promotedFollowUps
  }
  /// Inspects unowned pending ops left in a legacy pre-owner `local.sqlite` for manual local export/recovery.
  /// Opens the legacy database strictly read-only so main-thread checks never trigger WAL/DDL write locks.
  public static func inspectUnownedLegacyPendingOps(at legacyPath: String) throws -> [PendingOp] {
    guard FileManager.default.fileExists(atPath: legacyPath) else { return [] }
    let legacy = try Database(readOnly: legacyPath)
    let owner = (try? legacy.run("SELECT value FROM meta WHERE key='owner_user_id'"))?.first
      .flatMap { $0[0] }
    guard owner == nil else { return [] }
    let decoder = JSONDecoder()
    let rows: [[String?]]
    if let full = try? legacy.run(
      "SELECT client_op_id,payload_json,created_at,failed_reason,dispatched FROM pending_ops ORDER BY rowid"
    ) {
      rows = full
    } else if let older = try? legacy.run(
      "SELECT client_op_id,payload_json,created_at FROM pending_ops ORDER BY rowid"
    ) {
      rows = older.map { [$0[0], $0[1], $0[2], nil, "0"] }
    } else {
      return []
    }
    return try rows.compactMap { row in
      guard let id = row[0], let json = row[1] else { return nil }
      let ts = row[2].flatMap(Int.init) ?? 0
      let reason = row.count > 3 ? row[3].flatMap(CloudError.init(rawValue:)) : nil
      let dispatched = row.count > 4 ? ((row[4].flatMap(Int.init) ?? 0) != 0) : false
      return try PendingOp(
        clientOpId: id, write: decoder.decode(PendingWrite.self, from: Data(json.utf8)),
        createdAt: ts, failedReason: reason, dispatched: dispatched)
    }
  }
  /// Deletes ONLY the explicitly confirmed unowned legacy pending ops after re-verifying `owner_user_id IS NULL`.
  @discardableResult
  public static func clearLegacyPendingOps(at legacyPath: String, expectedClientOpIds: [String])
    throws -> Int
  {
    guard !expectedClientOpIds.isEmpty, FileManager.default.fileExists(atPath: legacyPath) else {
      return 0
    }
    let legacy = try Database(legacyPath)
    var deleted = 0
    try legacy.transaction {
      let owner = try legacy.run("SELECT value FROM meta WHERE key='owner_user_id'").first.flatMap {
        $0[0]
      }
      guard owner == nil else { throw CloudError.conflict }
      for id in expectedClientOpIds {
        let existed = try legacy.run("SELECT 1 FROM pending_ops WHERE client_op_id=?", [id])
        guard !existed.isEmpty else { continue }
        try legacy.run("DELETE FROM pending_ops WHERE client_op_id=?", [id])
        deleted += 1
      }
    }
    return deleted
  }
  /// Migrates pending ops from a legacy single-file `local.sqlite` only when ownership can be verified.
  public func migrateLegacyPendingOpsIfOwned(from legacyPath: String, expectedUserId: String) throws
  {
    guard FileManager.default.fileExists(atPath: legacyPath) else { return }
    let legacy = try Database(legacyPath)
    let legacyOwner = try legacy.run("SELECT value FROM meta WHERE key='owner_user_id'").first
      .flatMap { $0[0] }
    guard legacyOwner == expectedUserId else { return }
    let ops = try legacy.run(
      "SELECT client_op_id,kind,payload_json,created_at,failed_reason,dispatched FROM pending_ops ORDER BY rowid"
    )
    guard !ops.isEmpty else { return }
    try database.transaction {
      for row in ops {
        guard let id = row[0], let kind = row[1], let json = row[2], let ts = row[3] else {
          continue
        }
        try database.run(
          "INSERT INTO pending_ops(client_op_id,kind,payload_json,created_at,failed_reason,dispatched) VALUES(?,?,?,?,?,?) ON CONFLICT(client_op_id) DO NOTHING",
          [id, kind, json, ts, row[4], row[5] ?? "0"])
      }
    }
    try legacy.run("DELETE FROM pending_ops")
  }
  public func wipeAll() throws {
    do {
      try database.transaction {
        try database.run("DELETE FROM records")
        try database.run("DELETE FROM cursor")
        try database.run("DELETE FROM pending_ops")
        try database.run("DELETE FROM meta")
      }
      try database.run("PRAGMA wal_checkpoint(TRUNCATE)")
    } catch {
      invalidateCache()
      throw error
    }
    cachedRows = [:]
    cachedCursor = .some(nil)
    cachedOwnerUserId = .some(nil)
    diaryIdByClientOp = [:]
  }
}
