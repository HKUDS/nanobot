import NanobotProtocol

/// What the notice of an interrupted turn says, in the WebUI's words (`RecoveryNotice.tsx`).
extension RecoveryState {
    public var allowsContinue: Bool { canContinue != false }

    public var title: String {
        if reason == "model_request_failed" { return wholeFailure ?? failureTitle }
        return switch reason {
        case "restart_requires_confirmation": "The gateway restarted before the task finished"
        case "tool_state_unknown": "A tool may already have run"
        case "loop_guard": "The task was interrupted again"
        case "checkpoint_invalid": "Task recovery failed"
        default: status == "failed" ? "Task recovery failed" : "Task interrupted"
        }
    }

    public var explanation: String? {
        if !allowsContinue || status == "failed" {
            return "The saved task could not be restored safely. Review it before continuing."
        }
        guard reason == "model_request_failed" else {
            return "Review the task before continuing. Tools will not be replayed automatically."
        }
        if isAboutImages { return "This request includes images. Check the preset or use one that supports images." }
        if replyPreserved == true { return "Reply saved. You can continue." }
        if wholeFailure != nil { return nil }
        return switch failureErrorKind {
        case "authentication": "Sign in again or check the provider’s API key in model settings."
        case "billing": "Add credit or check billing for the provider account, then try again."
        default: "Try again later or choose another model."
        }
    }

    /// What to look into, by name.
    public var diagnostics: [(name: String, value: String)] {
        [("Provider", failureProvider), ("Model", failureModel), ("Error", failureDetail)].compactMap { name, value in
            guard let value, value.contains(where: { !$0.isWhitespace }) else { return nil }
            return (name, value)
        }
    }

    private var isAboutImages: Bool { failureErrorKind == "unsupported_image" || failureErrorKind == "image_request_rejected" }

    /// A failure that one line says all about.
    private var wholeFailure: String? {
        switch failureErrorKind {
        case "context_window_exceeded": TurnFailureText.line(kind: "model", errorKind: failureErrorKind)
        case "empty_final_response_length": "Output limit reached before the final reply"
        case "empty_final_response": "No final reply from the model"
        default: nil
        }
    }

    private var failureTitle: String {
        switch failureErrorKind {
        case "authentication": "Model provider authorization failed"
        case "billing": "Model provider quota is unavailable"
        case "connection": "Model connection failed"
        case "timeout": "Model provider request timed out"
        case "rate_limit": "Model provider rate limit reached"
        case "server": "Model provider service error"
        case "unsupported_image": "Image input is off for this preset"
        case "image_request_rejected": "The model rejected the image request"
        default: "Model provider request failed"
        }
    }
}
