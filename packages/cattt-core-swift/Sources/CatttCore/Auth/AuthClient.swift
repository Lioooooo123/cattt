import Foundation

public struct AppleNonce: Codable, Sendable, Equatable {
  public let nonce: String
  public let nonceHash: String
  public let expiresAt: Int64
}

public enum LoginCredential {
  case identityToken(String, nonce: String? = nil)
  case emailToken(String)
  case email(String)
}

public actor AuthClient {
  let transport: Transport
  private let store: TokenStore
  private var flight: Task<Tokens, Error>?
  private var generation = UUID()
  private var invalidated = false
  private var cachedTokens: Tokens?
  private var hasLoadedCache = false
  public init(
    baseURL: URL, session: URLSession = URLSession(configuration: .ephemeral), tokens: TokenStore
  ) {
    transport = Transport(baseURL: baseURL, session: session)
    store = tokens
  }
  public func invalidate() {
    invalidated = true
    generation = UUID()
    flight?.cancel()
    flight = nil
    cachedTokens = nil
    hasLoadedCache = false
  }
  public func current() throws -> Tokens {
    guard !invalidated else { throw CloudError.unauthorized }
    if !hasLoadedCache {
      cachedTokens = try store.read()
      hasLoadedCache = true
    }
    guard let tokens = cachedTokens else { throw CloudError.unauthorized }
    return tokens
  }
  public func appleNonce() async throws -> AppleNonce {
    do { return try await transport.send(transport.request("POST", "auth/apple/nonce")) } catch let e
      as HTTPFailure
    {
      throw e.code
    }
  }
  public func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws
  {
    guard !invalidated else { throw CancellationError() }
    var body: Row = ["deviceId": .string(deviceId), "nickname": .string(nickname)]
    switch credential {
    case .identityToken(let v, let nonce):
      body["identityToken"] = .string(v)
      if let nonce { body["nonce"] = .string(nonce) }
    case .emailToken(let v): body["emailToken"] = .string(v)
    case .email(let v): body["email"] = .string(v)
    }
    let epoch = generation
    do {
      let tokens: Tokens = try await transport.send(transport.request("POST", "auth/login", body))
      guard !invalidated, epoch == generation else { throw CancellationError() }
      try replace(tokens)
    } catch let e as HTTPFailure { throw e.code }
  }
  func refresh(rejected: Tokens) async throws -> Tokens {
    guard !invalidated else { throw CancellationError() }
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
        guard !invalidated, epoch == generation else { throw CancellationError() }
        let updated = Tokens(
          accessToken: next.accessToken, refreshToken: next.refreshToken, userId: latest.userId)
        try store.write(updated)
        cachedTokens = updated
        hasLoadedCache = true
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
    cachedTokens = tokens
    hasLoadedCache = true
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
