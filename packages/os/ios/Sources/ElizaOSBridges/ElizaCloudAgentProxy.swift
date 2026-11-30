import Foundation
import ElizaMemoryGraphCore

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
    public static let shared = ElizaCloudAgentProxy()

    private var baseURL: URL

    public init(baseURL: URL = URL(string: "https://api.alphaphone.dev")!) {
        self.baseURL = baseURL
    }

    public func configure(baseURL: URL) {
        self.baseURL = baseURL
    }

    public func forward(_ request: ElizaAgentRequest) async throws -> ElizaAgentResponse {
        let normalizedPath = request.path.hasPrefix("/") ? request.path : "/\(request.path)"
        guard let url = URL(string: baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + normalizedPath) else {
            throw URLError(.badURL)
        }

        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = request.method
        urlRequest.httpBody = request.body
        urlRequest.timeoutInterval = 30
        for (key, value) in request.headers {
            urlRequest.setValue(value, forHTTPHeaderField: key)
        }
        if urlRequest.value(forHTTPHeaderField: "Authorization") == nil,
           let token = AppGroupContainer.loadKeychainSecret(account: "eliza_sign_in_token"),
           !token.isEmpty {
            urlRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let (data, response) = try await URLSession.shared.data(for: urlRequest)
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
