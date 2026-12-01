import Foundation
import SQLite3

public struct LocalSnapshot {
  public let seq: Int
  public let rows: [String: [String: Row]]
}
public enum PendingWrite: Codable {
  case message(conversation: String, content: String)
  case diary(id: String?, date: String, content: String, catAllowed: Bool)
  var kind: String {
    if case .message = self { return "message" }
    return "diary"
  }
}
public struct PendingOp {
  public let clientOpId: String, write: PendingWrite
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
    try run("PRAGMA journal_mode=WAL")
    try run("PRAGMA secure_delete=ON")
    try run(
      "CREATE TABLE IF NOT EXISTS records(kind TEXT,id TEXT,json TEXT NOT NULL,PRIMARY KEY(kind,id))"
    )
    try run("CREATE TABLE IF NOT EXISTS cursor(seq INTEGER NOT NULL)")
    try run(
      "CREATE TABLE IF NOT EXISTS pending_ops(client_op_id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at INTEGER NOT NULL)"
    )
  }
  deinit { sqlite3_close(db) }
  @discardableResult func run(_ sql: String, _ args: [String] = []) throws -> [[String]] {
    var stmt: OpaquePointer?
    func failure() -> NSError { NSError(domain: "SQLite", code: Int(sqlite3_errcode(db))) }
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw failure() }
    defer { sqlite3_finalize(stmt) }
    for (i, value) in args.enumerated() {
      guard
        sqlite3_bind_text(
          stmt, Int32(i + 1), value, Int32(value.utf8.count),
          unsafeBitCast(-1, to: sqlite3_destructor_type.self)) == SQLITE_OK
      else { throw failure() }
    }
    var result: [[String]] = []
    while true {
      switch sqlite3_step(stmt) {
      case SQLITE_DONE: return result
      case SQLITE_ROW:
        result.append(
          (0..<sqlite3_column_count(stmt)).map { String(cString: sqlite3_column_text(stmt, $0)) })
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
  public init(path: String) throws { database = try Database(path) }
  public func cursor() throws -> Int? {
    try database.run("SELECT seq FROM cursor").first.flatMap { Int($0[0]) }
  }
  private func setCursor(_ seq: Int) throws {
    try database.run("DELETE FROM cursor")
    try database.run("INSERT INTO cursor VALUES(?)", [String(seq)])
  }
  public func snapshot() throws -> LocalSnapshot {
    var rows: [String: [String: Row]] = [:]
    for r in try database.run("SELECT kind,id,json FROM records") {
      rows[r[0], default: [:]][r[1]] = try JSONDecoder().decode(Row.self, from: Data(r[2].utf8))
    }
    return try LocalSnapshot(seq: cursor() ?? 0, rows: rows)
  }
  private func put(_ kind: String, _ id: String, _ row: Row) throws {
    let json = String(decoding: try JSONEncoder().encode(row), as: UTF8.self)
    try database.run("INSERT OR REPLACE INTO records VALUES(?,?,?)", [kind, id, json])
  }
  public func cacheYard(_ intent: YardIntent) throws {
    let row = try JSONDecoder().decode(Row.self, from: JSONEncoder().encode(intent))
    try put("yard", "current", row)
  }
  public func applyBootstrap(_ b: Bootstrap, messages: [Row] = []) throws {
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
        }
      }
      try setCursor(b.latestSeq)
    }
  }
  public func upsertMessages(_ messages: [Row]) throws {
    try database.transaction {
      for row in messages {
        guard case .string(let id) = row["id"] else { throw CloudError.invalid }
        try put("message", id, row)
      }
    }
  }
  public func applySyncEvents(_ events: [SyncEvent]) throws {
    try database.transaction {
      var seq = try cursor() ?? 0
      for e in events where e.seq > seq {
        if e.op == "delete" {
          try database.run(
            "DELETE FROM records WHERE kind=? AND id=?", [e.entity_type, e.entity_id])
        } else {
          guard e.op == "upsert" else { throw CloudError.invalid }
          try put(
            e.entity_type, e.entity_id,
            JSONDecoder().decode(Row.self, from: Data(e.payload_json.utf8)))
        }
        seq = e.seq
      }
      try setCursor(seq)
    }
  }
  public func enqueuePendingOp(_ write: PendingWrite, clientOpId: String = UUID().uuidString) throws
  {
    let json = String(decoding: try JSONEncoder().encode(write), as: UTF8.self)
    try database.run(
      "INSERT INTO pending_ops VALUES(?,?,?,?) ON CONFLICT(client_op_id) DO NOTHING",
      [clientOpId, write.kind, json, String(Int(Date().timeIntervalSince1970 * 1000))])
  }
  public func pendingOps() throws -> [PendingOp] {
    try database.run("SELECT client_op_id,payload_json FROM pending_ops ORDER BY rowid").map {
      try PendingOp(
        clientOpId: $0[0], write: JSONDecoder().decode(PendingWrite.self, from: Data($0[1].utf8)))
    }
  }
  public func removePendingOp(_ id: String) throws {
    try database.run("DELETE FROM pending_ops WHERE client_op_id=?", [id])
  }
  public func wipeAll() throws {
    try database.transaction {
      try database.run("DELETE FROM records")
      try database.run("DELETE FROM cursor")
      try database.run("DELETE FROM pending_ops")
    }
    try database.run("PRAGMA wal_checkpoint(TRUNCATE)")
  }
}
