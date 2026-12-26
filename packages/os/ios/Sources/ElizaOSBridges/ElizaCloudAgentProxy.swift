import Foundation

public struct ElizaAgentRequest: Sendable {
    public let path: String
    public let method: String
    public let headers: [String: String]
    public let body: Data?

    public init(path: String, method: String = "GET", headers: [String: String] = [:], body: Data? = nil) {
        self.path = path
        self.method = method
        self.headers = headers
        self.body = body
    }
}

public struct ElizaAgentResponse: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let body: String
}

public actor ElizaCloudAgentProxy {
    private let origin: ElizaAgentOrigin
    private let session: URLSession

    public init(baseURL: URL) throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        try self.init(baseURL: baseURL, session: URLSession(configuration: configuration))
    }

    init(baseURL: URL, session: URLSession) throws {
        guard let origin = ElizaAgentOrigin(baseURL: baseURL) else {
            throw URLError(.badURL)
        }
        self.origin = origin
        self.session = session
    }

    public func forward(_ request: ElizaAgentRequest) async throws -> ElizaAgentResponse {
        guard !request.headers.keys.contains(where: { ["host", ":authority"].contains($0.lowercased()) }),
              let url = origin.url(for: request.path) else {
            throw URLError(.badURL)
        }

        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = request.method
        urlRequest.httpBody = request.body
        urlRequest.timeoutInterval = 30
        urlRequest.httpShouldHandleCookies = false
        for (key, value) in request.headers {
            urlRequest.setValue(value, forHTTPHeaderField: key)
        }
        let (data, response) = try await session.data(for: urlRequest, delegate: origin)
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        var responseHeaders: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            responseHeaders[String(describing: k)] = String(describing: v)
        }
        return ElizaAgentResponse(
            status: http.statusCode,
            headers: responseHeaders,
            body: String(data: data, encoding: .utf8) ?? ""
        )
    }
}

private final class ElizaAgentOrigin: NSObject, URLSessionTaskDelegate {
    private let base: URLComponents

    init?(baseURL: URL) {
        guard let base = Self.httpsComponents(baseURL), base.query == nil, base.fragment == nil else {
            return nil
        }
        self.base = base
    }

    func url(for path: String) -> URL? {
        guard let route = URLComponents(string: path),
              route.scheme == nil, route.host == nil, route.fragment == nil, !path.hasPrefix("//"),
              !route.percentEncodedPath
                  .replacingOccurrences(of: "%2f", with: "/", options: .caseInsensitive)
                  .replacingOccurrences(of: "%5c", with: "/", options: .caseInsensitive)
                  .split(separator: "/").contains(where: { segment in
                  let decoded = segment.replacingOccurrences(of: "%2e", with: ".", options: .caseInsensitive)
                  return decoded == "." || decoded == ".."
              }) else {
            return nil
        }
        let basePath = base.percentEncodedPath
        let prefix = basePath.lastIndex(where: { $0 != "/" }).map { String(basePath[...$0]) } ?? ""
        let routePath = route.percentEncodedPath
        var target = base
        target.percentEncodedPath = prefix + (routePath.hasPrefix("/") ? routePath : "/\(routePath)")
        target.percentEncodedQuery = route.percentEncodedQuery
        return target.url
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        guard let target = request.url.flatMap(Self.httpsComponents),
              target.host?.lowercased() == base.host?.lowercased(),
              (target.port ?? 443) == (base.port ?? 443) else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }

    private static func httpsComponents(_ url: URL) -> URLComponents? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "https",
              let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil,
              parts.port.map({ (1...65535).contains($0) }) ?? true else {
            return nil
        }
        return parts
    }
}
