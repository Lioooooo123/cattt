import Foundation

struct HTTPFailure: Error { let status: Int, code: CloudError }
struct Transport {
  let baseURL: URL, session: URLSession
  private static let encoder = JSONEncoder()
  private static let decoder = JSONDecoder()

  func request(
    _ method: String, _ path: String, _ body: Row? = nil, query: [URLQueryItem] = [],
    token: String? = nil
  ) throws -> URLRequest {
    var url = baseURL.appending(path: "api/" + path)
    if !query.isEmpty { url.append(queryItems: query) }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue(TimeZone.current.identifier, forHTTPHeaderField: "X-Timezone")
    request.httpMethod = method
    if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    if let body {
      request.httpBody = try Self.encoder.encode(body)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return request
  }
  func rawRequest(_ method: String, _ path: String) -> URLRequest {
    var request = URLRequest(
      url: baseURL.appending(path: path), cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue(TimeZone.current.identifier, forHTTPHeaderField: "X-Timezone")
    request.httpMethod = method
    return request
  }
  func send<T: Decodable>(_ request: URLRequest) async throws -> T {
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    guard (200..<300).contains(http.statusCode) else {
      let code = (try? Self.decoder.decode([String: CloudError].self, from: data))?["error"]
      let fallback: CloudError =
        switch http.statusCode {
        case 401: .unauthorized
        case 403: .forbidden
        case 409: .conflict
        case 503: .unavailable
        default: .server
        }
      throw HTTPFailure(status: http.statusCode, code: code ?? fallback)
    }
    return try Self.decoder.decode(T.self, from: data)
  }
}
