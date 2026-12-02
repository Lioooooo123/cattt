import Foundation

public struct TurnStreamAccumulator {
  public struct Turn {
    public var content = "", status = "streaming", error: CloudError?, conversationId: String?
    public var utf16Count = 0
    fileprivate var seq: UInt64 = 0
    public init(
      content: String = "", status: String = "streaming", error: CloudError? = nil,
      conversationId: String? = nil, utf16Count: Int? = nil
    ) {
      self.content = content
      self.status = status
      self.error = error
      self.conversationId = conversationId
      self.utf16Count = utf16Count ?? content.utf16.count
    }
  }
  public private(set) var turns: [String: Turn] = [:]
  public private(set) var members: [PresenceMember] = []
  public private(set) var yard: YardIntent?
  public private(set) var published: String?
  private var nextSeq: UInt64 = 0
  public init() {}
  public mutating func apply(_ event: RealtimeEvent) throws {
    switch event.type {
    case "presence": members = event.members ?? []
    case "yard.intent": yard = event.intent
    case "workflow.published": published = event.id
    default:
      guard let id = event.turnId else { return }
      nextSeq &+= 1
      var turn = turns[id] ?? Turn(conversationId: event.conversationId)
      turn.seq = nextSeq
      if let conv = event.conversationId { turn.conversationId = conv }
      switch event.type {
      case "turn.snapshot":
        guard let content = event.content else { throw CloudError.invalid }
        let count = content.utf16.count
        guard count == event.offset else { throw CloudError.invalid }
        turn = Turn(
          content: content, conversationId: event.conversationId ?? turn.conversationId,
          utf16Count: count)
        turn.seq = nextSeq
      case "turn.delta":
        guard let offset = event.offset, let delta = event.delta, offset >= 0,
          offset <= turn.utf16Count
        else { throw CloudError.invalid }
        let overlap = turn.utf16Count - offset
        let deltaUTF16 = delta.utf16
        let deltaCount = deltaUTF16.count
        if overlap < deltaCount {
          if overlap == 0 {
            turn.content += delta
            turn.utf16Count += deltaCount
          } else {
            let suffix = deltaUTF16.dropFirst(overlap)
            turn.content += String(decoding: suffix, as: UTF16.self)
            turn.utf16Count += deltaCount - overlap
          }
        }
      case "turn.cancelled", "turn.done", "turn.failed":
        turn.status = String(event.type.dropFirst(5))
        turn.error = event.error
      default: return
      }
      turns[id] = turn
    }
  }

  /// Drops completed turns once they are confirmed in `LocalSnapshot`, keeping active streams
  /// and at most `maxCompleted` recent terminal turns so long sessions never accumulate unbounded text.
  public mutating func pruneCompleted(confirmedIds: Set<String> = [], maxCompleted: Int = 16) {
    for id in confirmedIds {
      if let turn = turns[id], turn.status != "streaming" {
        turns.removeValue(forKey: id)
      }
    }
    let completed = turns.filter { $0.value.status != "streaming" }
    guard completed.count > maxCompleted else { return }
    let sorted = completed.sorted { $0.value.seq < $1.value.seq }
    for (id, _) in sorted.prefix(completed.count - maxCompleted) {
      turns.removeValue(forKey: id)
    }
  }
}

public actor RealtimeClient {
  private let api: CloudAPIClient
  private let decoder = JSONDecoder()
  private let encoder = JSONEncoder()
  private var socket: URLSessionWebSocketTask?, loop: Task<Void, Never>?
  private var generation = UUID()
  private var scene = Scene.yard
  private let pingIntervalSeconds: Int
  public init(api: CloudAPIClient, pingIntervalSeconds: Int = 30) {
    self.api = api
    self.pingIntervalSeconds = pingIntervalSeconds
  }
  private func announce(_ ws: URLSessionWebSocketTask) async throws {
    let data = try encoder.encode(["scene": scene.rawValue])
    try await ws.send(.string(String(decoding: data, as: UTF8.self)))
  }
  public func setScene(_ value: Scene) async throws {
    scene = value
    if let socket { try await announce(socket) }
  }
  public func start(
    onConnect: @escaping () async throws -> Void,
    receive: @escaping (RealtimeEvent) async throws -> Void
  ) async {
    let next = UUID()
    generation = next
    await cancelLoop()
    guard generation == next else { return }
    let interval = pingIntervalSeconds
    loop = Task {
      var delay = 1
      while !Task.isCancelled {
        do {
          let transport = api.auth.transport
          let token = try await api.auth.current()
          try Task.checkCancellation()
          var request = try transport.request("GET", "ws", token: token.accessToken)
          var url = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
          url.scheme = url.scheme == "https" ? "wss" : "ws"
          request.url = url.url
          let ws = transport.session.webSocketTask(with: request)
          socket = ws
          ws.resume()
          // 网络静默断开时 ping 的回调可能永远不来；限时内没收到 pong 就主动断开，让外层重连。
          let pingTask: Task<Void, Never>? =
            interval > 0
            ? Task {
              while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(interval)) } catch { return }
                let pong = PongFlag()
                ws.sendPing { error in
                  if error != nil {
                    ws.cancel(with: .goingAway, reason: nil)
                  } else {
                    pong.mark()
                  }
                }
                do { try await Task.sleep(for: .seconds(min(interval, 10))) } catch { return }
                if !pong.received { ws.cancel(with: .goingAway, reason: nil) }
              }
            } : nil
          defer {
            pingTask?.cancel()
            ws.cancel(with: .goingAway, reason: nil)
            if socket === ws { socket = nil }
          }
          do {
            try await announce(ws)
            try await onConnect()
            while !Task.isCancelled {
              let message = try await ws.receive()
              let data: Data
              switch message {
              case .data(let bytes): data = bytes
              case .string(let text): data = Data(text.utf8)
              @unknown default: throw CloudError.invalid
              }
              try await receive(decoder.decode(RealtimeEvent.self, from: data))
              delay = 1
            }
          } catch {
            if error is CancellationError { break }
            let status = (ws.response as? HTTPURLResponse)?.statusCode
            if status == 401 {
              _ = try await api.auth.refresh(rejected: token)
            } else if status == 403 {
              // User has no active household yet; stop reconnecting until open/connect is invoked again.
              break
            }
            throw error
          }
        } catch {
          if Task.isCancelled || error is CancellationError { break }
          if let cloudError = error as? CloudError,
            cloudError == .unauthorized || cloudError == .forbidden
          {
            break
          }
          do { try await Task.sleep(for: .seconds(delay)) } catch { break }
          delay = min(30, delay * 2)
        }
      }
    }
  }
  public func stop() async {
    generation = UUID()
    await cancelLoop()
  }
  private func cancelLoop() async {
    let previous = loop
    loop = nil
    previous?.cancel()
    socket?.cancel(with: .goingAway, reason: nil)
    guard let previous else { return }
    // 旧循环可能卡在不响应取消的网络等待里；最多等 2 秒，避免刷新/重连跟着永远挂起。
    // 迟到退出的旧循环不会覆盖新连接：socket 只在仍指向自己时才清空。
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      let once = ResumeOnce(done)
      Task { await previous.value; once.resume() }
      Task { try? await Task.sleep(for: .seconds(2)); once.resume() }
    }
  }
}

private final class PongFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false
  func mark() { lock.withLock { value = true } }
  var received: Bool { lock.withLock { value } }
}

private final class ResumeOnce: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Void, Never>?
  init(_ continuation: CheckedContinuation<Void, Never>) { self.continuation = continuation }
  func resume() {
    let pending = lock.withLock { () -> CheckedContinuation<Void, Never>? in
      defer { continuation = nil }
      return continuation
    }
    pending?.resume()
  }
}
