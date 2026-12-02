#if os(iOS)
import AuthenticationServices
import CryptoKit
import Foundation
import UIKit
import ElizaMemoryGraphCore

public struct PKCEPair: Sendable {
    public let verifier: String
    public let challenge: String
    public let state: String
}

public struct ElizaSignInSessionResult: Sendable {
    public let callbackURL: URL
    public let code: String?
    public let state: String?
}

@MainActor
public final class ElizaSignInCore: NSObject, ASWebAuthenticationPresentationContextProviding {
    public static let shared = ElizaSignInCore()

    private var activeSession: ASWebAuthenticationSession?

    public static func generatePKCE() -> PKCEPair {
        let verifierBytes = (0..<32).map { _ in UInt8.random(in: 0...255) }
        let verifier = base64URLEncode(Data(verifierBytes))
        let digest = SHA256.hash(data: Data(verifier.utf8))
        let challenge = base64URLEncode(Data(digest))
        let stateBytes = (0..<16).map { _ in UInt8.random(in: 0...255) }
        let state = base64URLEncode(Data(stateBytes))
        return PKCEPair(verifier: verifier, challenge: challenge, state: state)
    }

    public func startWebAuth(
        authorizeURL: URL,
        callbackScheme: String,
        ephemeral: Bool = false
    ) async throws -> ElizaSignInSessionResult {
        try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(
                url: authorizeURL,
                callbackURLScheme: callbackScheme
            ) { [weak self] callbackURL, error in
                Task { @MainActor in
                    self?.activeSession = nil
                    if let error {
                        continuation.resume(throwing: error)
                        return
                    }
                    guard let callbackURL else {
                        continuation.resume(throwing: NSError(
                            domain: "ElizaSignIn",
                            code: -1,
                            userInfo: [NSLocalizedDescriptionKey: "Missing authentication callback URL"]
                        ))
                        return
                    }
                    let components = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)
                    let code = components?.queryItems?.first(where: { $0.name == "code" })?.value
                    let state = components?.queryItems?.first(where: { $0.name == "state" })?.value
                    continuation.resume(returning: ElizaSignInSessionResult(
                        callbackURL: callbackURL,
                        code: code,
                        state: state
                    ))
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = ephemeral
            self.activeSession = session
            session.start()
        }
    }

    public func saveAuthToken(_ token: String) {
        AppGroupContainer.saveKeychainSecret(token, account: "eliza_sign_in_token")
    }

    public func loadAuthToken() -> String? {
        AppGroupContainer.loadKeychainSecret(account: "eliza_sign_in_token")
    }

    public func clearAuthToken() {
        AppGroupContainer.deleteKeychainSecret(account: "eliza_sign_in_token")
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let window = scenes.flatMap(\.windows).first(where: \.isKeyWindow) {
            return window
        }
        return scenes.first?.windows.first ?? ASPresentationAnchor()
    }

    private static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
#endif
