import Foundation

public struct TurnStreamAccumulator {
  public struct Turn {
    public var content = "", status = "streaming", error: CloudError?, conversationId: String?
  }
  public private(set) var turns: [String: Turn] = [:]
  public private(set) var members: [PresenceMember] = []
  public private(set) var yard: YardIntent?
  public private(set) var published: String?
  public init() {}
  public mutating func apply(_ event: RealtimeEvent) throws {
    switch event.type {
    case "presence": members = event.members ?? []
    case "yard.intent": yard = event.intent
    case "workflow.published": published = event.id
    default:
      guard let id = event.turnId else { return }
      var turn = turns[id] ?? Turn(conversationId: event.conversationId)
      if let conv = event.conversationId { turn.conversationId = conv }
      switch event.type {
      case "turn.snapshot":
        guard let content = event.content, content.utf16.count == event.offset else {
          throw CloudError.invalid
        }
        turn = Turn(content: content, conversationId: event.conversationId ?? turn.conversationId)
      case "turn.delta":
        guard let offset = event.offset, let delta = event.delta, offset >= 0,
          offset <= turn.content.utf16.count
        else { throw CloudError.invalid }
        let overlap = turn.content.utf16.count - offset
        if overlap < delta.utf16.count {
          turn.content += String(decoding: delta.utf16.dropFirst(overlap), as: UTF16.self)
        }
      case "turn.cancelled", "turn.done", "turn.failed":
        turn.status = String(event.type.dropFirst(5))
        turn.error = event.error
      default: return
      }
      turns[id] = turn
    }
  }
}

public actor RealtimeClient {
  private let api: CloudAPIClient
  private var socket: URLSessionWebSocketTask?, loop: Task<Void, Never>?
  private var generation = UUID()
  private var scene = Scene.yard
  public init(api: CloudAPIClient) { self.api = api }
  private func announce(_ ws: URLSessionWebSocketTask) async throws {
    let data = try JSONEncoder().encode(["scene": scene.rawValue])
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
          defer {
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
              try await receive(JSONDecoder().decode(RealtimeEvent.self, from: data))
              delay = 1
            }
          } catch {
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
          if Task.isCancelled { break }
          try? await Task.sleep(for: .seconds(delay))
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
    await previous?.value
  }
}
