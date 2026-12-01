import SQLite3
import XCTest

@testable import CatttCore

final class CoreTests: XCTestCase {
  func testPersistenceAndRetraction() async throws {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
    defer { try? FileManager.default.removeItem(atPath: path) }
    var store: LocalStore? = try LocalStore(path: path)
    let event = SyncEvent(
      seq: 1, entity_type: "memory", entity_id: "a", op: "upsert",
      payload_json: #"{"content":"旧记忆"}"#)
    try await store!.applySyncEvents([event])
    store = nil
    let reopened = try LocalStore(path: path)
    var reader: OpaquePointer?
    XCTAssertEqual(sqlite3_open_v2(path, &reader, SQLITE_OPEN_READONLY, nil), SQLITE_OK)
    defer { sqlite3_close(reader) }
    func scalar(_ sql: String) throws -> String {
      var stmt: OpaquePointer?
      XCTAssertEqual(sqlite3_prepare_v2(reader, sql, -1, &stmt, nil), SQLITE_OK)
      defer { sqlite3_finalize(stmt) }
      XCTAssertEqual(sqlite3_step(stmt), SQLITE_ROW)
      return String(cString: try XCTUnwrap(sqlite3_column_text(stmt, 0)))
    }
    XCTAssertEqual(try scalar("PRAGMA journal_mode"), "wal")
    let before = try await reopened.snapshot()
    XCTAssertEqual(before.seq, 1)
    XCTAssertNotNil(before.rows["memory"]?["a"])
    try await reopened.applySyncEvents([
      SyncEvent(seq: 2, entity_type: "memory", entity_id: "a", op: "delete", payload_json: "null")
    ])
    let after = try await reopened.snapshot()
    XCTAssertEqual(try scalar("SELECT count(*) FROM records"), "0")
    XCTAssertNil(after.rows["memory"]?["a"])
  }

  func testResumeAcrossUnicodeAndRepeat() throws {
    var turn = TurnStreamAccumulator()
    for json in [
      #"{"type":"turn.snapshot","turnId":"t","offset":3,"content":"猫🐈"}"#,
      #"{"type":"turn.delta","turnId":"t","offset":3,"delta":"来了"}"#,
      #"{"type":"turn.delta","turnId":"t","offset":3,"delta":"来了"}"#,
      #"{"type":"turn.failed","turnId":"t","error":"byok_quota_exceeded"}"#,
    ] {
      try turn.apply(JSONDecoder().decode(RealtimeEvent.self, from: Data(json.utf8)))
    }
    XCTAssertEqual(turn.turns["t"]?.content, "猫🐈来了")
    XCTAssertEqual(turn.turns["t"]?.error, .byok_quota_exceeded)
  }
}
