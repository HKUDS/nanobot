import Foundation
import NanobotModel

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

/// Reads a file into memory up to a limit: an answer can name any address on the web, and what it
/// leads to loads as soon as it's on screen.
final class LimitedLoad: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct TooLarge: Error {}

    private let limit: Int
    // Only touched on the session's delegate queue, which is serial, and before the task starts.
    private var data = Data()
    private var isTooLarge = false
    private var done: CheckedContinuation<(Data, URLResponse), any Error>?

    private init(limit: Int) { self.limit = limit }

    static func data(for request: URLRequest, in session: URLSession, limit: Int) async throws -> (Data, URLResponse) {
        let load = LimitedLoad(limit: limit)
        let task = session.dataTask(with: request)
        task.delegate = load
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                load.done = continuation
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
        isTooLarge = response.expectedContentLength > Int64(limit)
        return isTooLarge ? .cancel : .allow
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        // The length can be missing, or a lie.
        guard self.data.count + data.count <= limit else {
            isTooLarge = true
            dataTask.cancel()
            return
        }
        self.data.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        if isTooLarge {
            done?.resume(throwing: TooLarge())
        } else if let error {
            done?.resume(throwing: error)
        } else if let response = task.response {
            done?.resume(returning: (data, response))
        } else {
            done?.resume(throwing: GatewayError.invalidResponse("no response"))
        }
        done = nil
    }
}
