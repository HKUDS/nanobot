import Foundation

/// What became of a turn that broke off: a model request failed, or the gateway stopped in the middle of it.
public struct RecoveryState: Sendable, Hashable, Codable {
    /// `awaiting_user`, `failed`, `resuming` or `recovered`.
    public var status: String
    public var recoveryId: String
    public var reason: String?
    /// nil is yes.
    public var canContinue: Bool?
    public var failureErrorKind: String?
    public var failureProvider: String?
    public var failureModel: String?
    public var failureDetail: String?
    public var replyPreserved: Bool?

    public init(
        status: String, recoveryId: String, reason: String? = nil, canContinue: Bool? = nil,
        failureErrorKind: String? = nil, failureProvider: String? = nil, failureModel: String? = nil,
        failureDetail: String? = nil, replyPreserved: Bool? = nil
    ) {
        self.status = status
        self.recoveryId = recoveryId
        self.reason = reason
        self.canContinue = canContinue
        self.failureErrorKind = failureErrorKind
        self.failureProvider = failureProvider
        self.failureModel = failureModel
        self.failureDetail = failureDetail
        self.replyPreserved = replyPreserved
    }

    /// From a reply to a request, whose keys are still the gateway's.
    public init(document: JSONValue) throws {
        self = try Wire.decoder.decode(Self.self, from: JSONEncoder().encode(document))
    }

    /// Someone has to say how it goes on.
    public var needsDecision: Bool { status == "awaiting_user" || status == "failed" }
    public var isResuming: Bool { status == "resuming" }
    /// The gateway names the turn that carries on after it.
    public var turnId: String { "recovery:\(recoveryId)" }
}

public enum RecoveryAction: String, Sendable {
    case `continue`, dismiss
}
