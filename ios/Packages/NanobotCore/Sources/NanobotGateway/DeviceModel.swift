import Foundation
import UniformTypeIdentifiers

/// Which device this is. iOS calls every phone "iPhone" unless Apple grants an app the name its owner gave it.
public enum DeviceModel {
    /// Such as "iPhone19,2".
    public static var code: String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var system = utsname()
        uname(&system)
        return withUnsafeBytes(of: &system.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }

    /// Such as "iPhone 18 Pro", from the system's own list. Nil for a model that isn't on it.
    public static func productName(of code: String) -> String? {
        UTType(tag: code, tagClass: UTTagClass(rawValue: "com.apple.device-model-code"), conformingTo: nil)?.localizedDescription
    }
}
