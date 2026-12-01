import Foundation
import Security

public protocol TokenStore {
  func read() throws -> Tokens?
  func write(_ tokens: Tokens?) throws
}
public final class InMemoryTokenStore: TokenStore {
  private var value: Tokens?
  private let lock = NSLock()
  public init() {}
  public func read() -> Tokens? { lock.withLock { value } }
  public func write(_ tokens: Tokens?) { lock.withLock { value = tokens } }
}
public struct KeychainTokenStore: TokenStore {
  private let query: [String: Any]
  public init(service: String, account: String) {
    query = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }
  private func check(_ status: OSStatus) throws {
    guard status == errSecSuccess else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
  }
  public func read() throws -> Tokens? {
    var result: CFTypeRef?
    var lookup = query
    lookup[kSecReturnData as String] = true
    let status = SecItemCopyMatching(lookup as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    try check(status)
    guard let data = result as? Data else { throw CloudError.invalid }
    return try JSONDecoder().decode(Tokens.self, from: data)
  }
  public func write(_ tokens: Tokens?) throws {
    guard let tokens else {
      let status = SecItemDelete(query as CFDictionary)
      if status != errSecItemNotFound { try check(status) }
      return
    }
    let values: [String: Any] = [
      kSecValueData as String: try JSONEncoder().encode(tokens),
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
    if status == errSecItemNotFound {
      try check(SecItemAdd(query.merging(values) { _, v in v } as CFDictionary, nil))
    } else {
      try check(status)
    }
  }
}
