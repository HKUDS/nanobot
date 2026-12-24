import Foundation

final class ProcessRunner: Sendable {
    func run(
        _ executable: URL,
        arguments: [String],
        label: String,
        environment: [String: String] = RuntimeEnvironment.make()
    ) async throws -> ProcessResult {
        try AppPaths.validateProfile()
        AppLog.write("\(label): starting")
        let workingDirectory = AppPaths.root

        return try await Task.detached(priority: .userInitiated) {
            let process = Process()
            let stdout = Pipe()
            let stderr = Pipe()
            process.executableURL = executable
            process.arguments = arguments
            process.currentDirectoryURL = workingDirectory
            process.environment = environment
            process.standardOutput = stdout
            process.standardError = stderr

            try process.run()
            async let outputData = Task.detached {
                stdout.fileHandleForReading.readDataToEndOfFile()
            }.value
            async let errorData = Task.detached {
                stderr.fileHandleForReading.readDataToEndOfFile()
            }.value

            process.waitUntilExit()
            let result = ProcessResult(
                exitCode: process.terminationStatus,
                standardOutput: String(decoding: await outputData, as: UTF8.self),
                standardError: String(decoding: await errorData, as: UTF8.self)
            )
            AppLog.write("\(label): exit code \(result.exitCode)")
            return result
        }.value
    }
}
