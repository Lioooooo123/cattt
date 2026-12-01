import Foundation

public enum LoginCredential {
  case identityToken(String)
  case emailToken(String)
  case email(String)
}

public actor AuthClient {
  let transport: Transport
  private let store: TokenStore
  private var flight: Task<Tokens, Error>?
  private var generation = UUID()
  public init(
    baseURL: URL, session: URLSession = URLSession(configuration: .ephemeral), tokens: TokenStore
  ) {
    transport = Transport(baseURL: baseURL, session: session)
    store = tokens
  }
  public func current() throws -> Tokens {
    guard let tokens = try store.read() else { throw CloudError.unauthorized }
    return tokens
  }
  public func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws
  {
    var body: Row = ["deviceId": .string(deviceId), "nickname": .string(nickname)]
    switch credential {
    case .identityToken(let v): body["identityToken"] = .string(v)
    case .emailToken(let v): body["emailToken"] = .string(v)
    case .email(let v): body["email"] = .string(v)
    }
    let epoch = generation
    do {
      let tokens: Tokens = try await transport.send(transport.request("POST", "auth/login", body))
      guard epoch == generation else { throw CancellationError() }
      try replace(tokens)
    } catch let e as HTTPFailure { throw e.code }
  }
  func refresh(rejected: Tokens) async throws -> Tokens {
    let latest = try current()
    guard latest.userId == rejected.userId else { throw CloudError.unauthorized }
    if latest != rejected { return latest }
    if let flight { return try await flight.value }
    let epoch = generation
    let task = Task<Tokens, Error> {
      defer { if generation == epoch { flight = nil } }
      do {
        let next: Tokens = try await transport.send(
          transport.request("POST", "auth/refresh", ["refreshToken": .string(latest.refreshToken)]))
        guard epoch == generation else { throw CancellationError() }
        let updated = Tokens(
          accessToken: next.accessToken, refreshToken: next.refreshToken, userId: latest.userId)
        try store.write(updated)
        return updated
      } catch let e as HTTPFailure { throw e.code }
    }
    flight = task
    return try await task.value
  }
  private func replace(_ tokens: Tokens?) throws {
    generation = UUID()
    flight?.cancel()
    flight = nil
    try store.write(tokens)
  }
  public func clear() throws { try replace(nil) }
  public func logout() async throws {
    do { let _: OK = try await CloudAPIClient(auth: self).call("POST", "auth/logout") } catch {
      try clear()
      throw error
    }
    try clear()
  }
}
