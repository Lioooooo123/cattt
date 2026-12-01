import Foundation

struct HTTPFailure: Error { let status: Int, code: CloudError }
struct Transport {
  let baseURL: URL, session: URLSession
  func request(
    _ method: String, _ path: String, _ body: Row? = nil, query: [URLQueryItem] = [],
    token: String? = nil
  ) throws -> URLRequest {
    var url = baseURL.appending(path: "api/" + path)
    if !query.isEmpty { url.append(queryItems: query) }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    request.httpMethod = method
    if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    if let body {
      request.httpBody = try JSONEncoder().encode(body)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return request
  }
  func send<T: Decodable>(_ request: URLRequest) async throws -> T {
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    guard (200..<300).contains(http.statusCode) else {
      let code = (try? JSONDecoder().decode([String: CloudError].self, from: data))?["error"]
      throw HTTPFailure(
        status: http.statusCode, code: code ?? (http.statusCode == 401 ? .unauthorized : .server))
    }
    return try JSONDecoder().decode(T.self, from: data)
  }
}
