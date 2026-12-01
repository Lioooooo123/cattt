import CatttCore
import SwiftUI

@MainActor public final class CloudSessionController: ObservableObject {
  public let session: CloudSession
  public var snapshot: LocalSnapshot? { session.snapshot }
  @Published public private(set) var inviteCode = ""
  @Published public private(set) var keyMask: String?
  @Published public private(set) var usage: UsageSummary?
  public var signedIn: Bool { session.signedIn }
  public init(
    baseURL: URL, path: String, tokens: TokenStore,
    transport: URLSession = URLSession(configuration: .ephemeral)
  )
    throws
  {
    session = try CloudSession(baseURL: baseURL, path: path, tokens: tokens, session: transport)
    session.changed = { [weak self] in self?.objectWillChange.send() }
  }
  public func login(_ credential: LoginCredential, deviceId: String, nickname: String) async throws
  {
    try await session.login(credential, deviceId: deviceId, nickname: nickname)
  }
  public func openYard() async throws {
    try await session.loadCached()
    try await session.refresh()
    try await session.connect()
  }
  public func create() async throws {
    _ = try await session.api.createHousehold()
    try await openYard()
  }
  public func join(_ code: String) async throws {
    _ = try await session.api.join(code: code)
    try await openYard()
  }
  public func invite() async throws { inviteCode = try await session.api.invite().code }
  public func configure(
    _ provider: ByokProviderPreset, key: String, verify: Bool, baseUrl: String? = nil,
    smart: String? = nil, fast: String? = nil
  ) async throws {
    keyMask = try await session.api.configure(
      provider: provider, key: key, verify: verify, baseUrl: baseUrl, smart: smart, fast: fast
    ).keyMask
  }
  public func loadBilling() async throws {
    keyMask = try await session.api.byok()?.keyMask
    usage = try await session.api.usage()
  }
  public func exportPersonal() async throws -> Data {
    try await JSONEncoder().encode(session.api.exportPersonal())
  }
  public func loadOlderMessages(in conversationId: String, limit: Int = 50) async throws -> Int {
    try await session.loadOlderMessages(in: conversationId, limit: limit)
  }
  public func disconnect(leaving: Bool = false, discardUnsynced: Bool = false) async throws {
    defer {
      if !signedIn {
        inviteCode = ""
        keyMask = nil
        usage = nil
      }
    }
    try await session.disconnect(leaving: leaving, discardUnsynced: discardUnsynced)
  }
}
