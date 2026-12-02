import Foundation

public struct CloudProjectedMessage: Identifiable, Equatable {
  public enum Status: Equatable {
    case sending, sent, streaming, stopped, failed(CloudError?), done
  }
  public let id: String
  public let conversationId: String
  public let isCat: Bool
  public let senderMemberId: String?
  public let senderName: String
  public let content: String
  public let status: Status
  public let createdAt: Int
  public let clientOpId: String?
  public let isPending: Bool
}

public struct CloudProjectedDiary: Identifiable, Equatable {
  public let id: String
  public let cloudId: String?
  public let dateKey: String
  public let content: String
  public let catAllowed: Bool
  /// Server-confirmed (or already-dispatched) `catAllowed` state, preserved alongside pending edits
  /// so UI can distinguish confirmed privacy from "撤回待同步".
  public let confirmedCatAllowed: Bool?
  public let isCatDiary: Bool
  public let createdAt: Int
  public let clientOpId: String?
  public let isPending: Bool
  public let failedReason: CloudError?
}

public enum CloudProjection {
  public static func memberNicknames(from snapshot: LocalSnapshot?) -> [String: String] {
    Dictionary(
      uniqueKeysWithValues: (snapshot?.rows["member"] ?? [:]).compactMap { id, row in
        if case .string(let name) = row["nickname"] { return (id, name) }
        return nil
      })
  }

  public static func conversations(from snapshot: LocalSnapshot?) -> [(id: String, title: String, isGroup: Bool)] {
    let rooms = snapshot?.rows["conversation"] ?? [:]
    return rooms.keys.sorted().map { id in
      let isGroup = rooms[id]?["kind"] == .string("group")
      return (id: id, title: isGroup ? "我们仨" : "我和团子", isGroup: isGroup)
    }
  }

  /// Projects server messages + live TurnStreamAccumulator deltas + local pending/failed message ops
  /// according to the authoritative Edge SQLite schema (`sender_kind`, `sender_member_id`, `nickname`).
  public static func messages(
    in conversationId: String,
    snapshot: LocalSnapshot?,
    stream: TurnStreamAccumulator,
    pendingOps: [PendingOp],
    currentUserId: String?
  ) -> [CloudProjectedMessage] {
    guard !conversationId.isEmpty else { return [] }
    let members = memberNicknames(from: snapshot)
    let rows = snapshot?.rows["message"] ?? [:]
    var knownOpIds = Set<String>()
    var knownIds = Set<String>()
    var result: [CloudProjectedMessage] = []

    for (id, row) in rows {
      guard row["conversation_id"] == .string(conversationId),
        case .string(let storedContent) = row["content"],
        case .int(let createdAt) = row["created_at"]
      else { continue }
      knownIds.insert(id)
      var clientOpId: String?
      if case .string(let op) = row["client_op_id"] {
        clientOpId = op
        knownOpIds.insert(op)
      }
      let senderKind: String =
        if case .string(let k) = row["sender_kind"] { k } else { "member" }
      let isCat = senderKind == "cat"
      let senderMemberId: String? =
        if case .string(let mid) = row["sender_member_id"] { mid } else { nil }
      let senderName: String
      if isCat {
        senderName = "团子"
      } else if senderKind == "system" {
        senderName = "系统"
      } else if let senderMemberId {
        senderName = senderMemberId == currentUserId ? "我" : (members[senderMemberId] ?? "成员")
      } else {
        senderName = "我"
      }
      let statusRaw: String = if case .string(let s) = row["status"] { s } else { "done" }
      let live = stream.turns[id]
      let effectiveStatus = live?.status ?? statusRaw
      let content = (statusRaw == "streaming" ? live?.content : nil) ?? storedContent
      let status: CloudProjectedMessage.Status
      if isCat {
        switch effectiveStatus {
        case "streaming": status = .streaming
        case "cancelled", "stopped": status = .stopped
        case "failed": status = .failed(live?.error)
        default: status = .done
        }
      } else {
        status = .sent
      }
      result.append(
        CloudProjectedMessage(
          id: id,
          conversationId: conversationId,
          isCat: isCat,
          senderMemberId: senderMemberId,
          senderName: senderName,
          content: content,
          status: status,
          createdAt: createdAt,
          clientOpId: clientOpId,
          isPending: false))
    }

    // Project live streaming turns initiated by partner before sync fetches the message row.
    // Resolve conversation across ALL snapshot messages first so events missing conversationId
    // (such as `turn.failed` from another room) never bleed into the wrong conversation.
    var allMessageConversations: [String: String] = [:]
    for (id, row) in rows {
      if case .string(let cid) = row["conversation_id"] { allMessageConversations[id] = cid }
    }
    let baseOrderTs = (result.map(\.createdAt).max() ?? 0) + 1
    for (turnId, turn) in stream.turns where !knownIds.contains(turnId) {
      let resolvedConv = turn.conversationId ?? allMessageConversations[turnId]
      guard resolvedConv == conversationId else { continue }
      guard turn.status == "streaming" || turn.status == "failed" else { continue }
      let status: CloudProjectedMessage.Status =
        turn.status == "streaming" ? .streaming : .failed(turn.error)
      result.append(
        CloudProjectedMessage(
          id: turnId,
          conversationId: conversationId,
          isCat: true,
          senderMemberId: nil,
          senderName: "团子",
          content: turn.content,
          status: status,
          createdAt: baseOrderTs,
          clientOpId: nil,
          isPending: false))
    }

    // Merge unconfirmed local pending / failed writes so optimistic bubbles never vanish on refresh.
    for op in pendingOps {
      guard case .message(let conv, let content) = op.write, conv == conversationId else {
        continue
      }
      guard !knownOpIds.contains(op.clientOpId) else { continue }
      result.append(
        CloudProjectedMessage(
          id: "pending:" + op.clientOpId,
          conversationId: conversationId,
          isCat: false,
          senderMemberId: currentUserId,
          senderName: "我",
          content: content,
          status: op.failedReason.map { .failed($0) } ?? .sending,
          createdAt: op.createdAt > 0 ? op.createdAt : baseOrderTs + 1,
          clientOpId: op.clientOpId,
          isPending: true))
    }

    return result.sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
  }

  /// Projects personal diaries + cat diaries + pending/failed diary edits using authoritative `date_key`.
  public static func diaries(
    snapshot: LocalSnapshot?,
    pendingOps: [PendingOp]
  ) -> [CloudProjectedDiary] {
    var byCloudId: [String: CloudProjectedDiary] = [:]
    var knownOpIds = Set<String>()

    for (id, row) in snapshot?.rows["diary"] ?? [:] {
      guard case .string(let content) = row["content"] else { continue }
      if case .int(let deleted) = row["deleted_at"], deleted > 0 { continue }
      let dateKey: String = if case .string(let d) = row["date_key"] { d } else { "" }
      let createdAt: Int = if case .int(let t) = row["created_at"] { t } else { 0 }
      let catAllowed: Bool =
        if case .int(let n) = row["cat_allowed"] { n != 0 }
        else if case .bool(let b) = row["cat_allowed"] { b }
        else { false }
      var opId: String?
      if case .string(let op) = row["client_op_id"] {
        opId = op
        knownOpIds.insert(op)
      }
      byCloudId[id] = CloudProjectedDiary(
        id: "cloud-diary:" + id,
        cloudId: id,
        dateKey: dateKey,
        content: content,
        catAllowed: catAllowed,
        confirmedCatAllowed: catAllowed,
        isCatDiary: false,
        createdAt: createdAt,
        clientOpId: opId,
        isPending: false,
        failedReason: nil)
    }

    // Collect follow-up visibility edits targeting already-dispatched diary creation ops.
    var followUpsByCreateOp: [String: (date: String, content: String, catAllowed: Bool, failedReason: CloudError?)] = [:]
    for op in pendingOps {
      if case .diaryFollowUp(let createOpId, let dateKey, let content, let catAllowed) = op.write {
        followUpsByCreateOp[createOpId] = (dateKey, content, catAllowed, op.failedReason)
      }
    }

    // Apply pending local diary writes on top of server rows (preserving unconfirmed permission edits!).
    var pendingNew: [CloudProjectedDiary] = []
    for op in pendingOps {
      guard case .diary(let targetId, let dateKey, let content, let catAllowed) = op.write else {
        continue
      }
      guard !knownOpIds.contains(op.clientOpId) else { continue }
      if let targetId, let existing = byCloudId[targetId] {
        // When a permission/content edit was permanently rejected, keep the server's confirmed state
        // instead of falsely displaying the rejected revocation as active.
        let effectiveAllowed = op.failedReason == nil ? catAllowed : existing.catAllowed
        let effectiveContent = op.failedReason == nil ? content : existing.content
        byCloudId[targetId] = CloudProjectedDiary(
          id: existing.id,
          cloudId: targetId,
          dateKey: existing.dateKey.isEmpty ? dateKey : existing.dateKey,
          content: effectiveContent,
          catAllowed: effectiveAllowed,
          confirmedCatAllowed: existing.confirmedCatAllowed,
          isCatDiary: false,
          createdAt: existing.createdAt,
          clientOpId: op.clientOpId,
          isPending: true,
          failedReason: op.failedReason)
      } else {
        let followUp = followUpsByCreateOp[op.clientOpId]
        let effectiveAllowed: Bool
        let effectiveContent: String
        let effectiveConfirmed: Bool?
        if let followUp, followUp.failedReason == nil {
          effectiveAllowed = followUp.catAllowed
          effectiveContent = followUp.content
          // Creation op was already dispatched over the wire: if it carried `catAllowed=true`,
          // treat server exposure as possible until the follow-up revoke is confirmed.
          effectiveConfirmed = (op.dispatched && catAllowed) ? true : nil
        } else {
          effectiveAllowed = catAllowed
          effectiveContent = content
          effectiveConfirmed = nil
        }
        pendingNew.append(
          CloudProjectedDiary(
            id: "pending-diary:" + op.clientOpId,
            cloudId: targetId,
            dateKey: dateKey,
            content: effectiveContent,
            catAllowed: effectiveAllowed,
            confirmedCatAllowed: effectiveConfirmed,
            isCatDiary: false,
            createdAt: op.createdAt,
            clientOpId: op.clientOpId,
            isPending: true,
            failedReason: followUp?.failedReason ?? op.failedReason))
      }
    }

    var catEntries: [CloudProjectedDiary] = []
    for (id, row) in snapshot?.rows["cat_diary"] ?? [:] {
      guard case .string(let summary) = row["summary"] else { continue }
      let dateKey: String = if case .string(let d) = row["date_key"] { d } else { "" }
      let createdAt: Int = if case .int(let t) = row["created_at"] { t } else { 0 }
      catEntries.append(
        CloudProjectedDiary(
          id: "daily-cat:" + id,
          cloudId: id,
          dateKey: dateKey,
          content: summary,
          catAllowed: true,
          confirmedCatAllowed: true,
          isCatDiary: true,
          createdAt: createdAt,
          clientOpId: nil,
          isPending: false,
          failedReason: nil))
    }

    return (Array(byCloudId.values) + pendingNew + catEntries).sorted {
      ($0.createdAt, $0.id) < ($1.createdAt, $1.id)
    }
  }
}
