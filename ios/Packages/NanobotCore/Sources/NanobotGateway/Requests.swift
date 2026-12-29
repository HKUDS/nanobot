import Foundation

/// Follows a redirect only where the gateway's password may go: the same host, and never from HTTPS
/// back to HTTP. URLSession would send its custom header along to wherever the address leads.
final class SameHostRedirects: NSObject, URLSessionTaskDelegate {
    static let shared = SameHostRedirects()

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        Self.allows(from: response.url, to: request.url) ? request : nil
    }

    static func allows(from old: URL?, to new: URL?) -> Bool {
        guard let old, let new, let host = old.host()?.lowercased(), host == new.host()?.lowercased() else { return false }
        return new.scheme?.lowercased() == "https" || old.scheme?.lowercased() == "http"
    }
}
