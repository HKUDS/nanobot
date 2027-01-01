import Darwin
import Foundation

enum CommandMode: String {
    case terminal = "--terminal"
    case retiredInstallTerminal = "--install-terminal-command"
    case removeTerminal = "--remove-terminal-command"
    case bootstrap = "--bootstrap"
    case verify = "--verify-installation"
    case repair = "--repair"
    case start = "--start-gateway"
    case stop = "--stop-gateway"
    case restart = "--restart-gateway"
    case status = "--status"
    case updateMain = "--update-to-main"

    static var current: CommandMode? {
        // Terminal arguments must never reach the gateway lifecycle flag scanner.
        if ProcessInfo.processInfo.arguments.dropFirst().first == "--terminal" { return .terminal }
        return ProcessInfo.processInfo.arguments.dropFirst().compactMap(CommandMode.init(rawValue:)).first
    }

    func run() async -> Int32 {
        if self == .removeTerminal && ProcessInfo.processInfo.arguments.count != 2 {
            fputs("Terminal registration does not accept additional options.\n", stderr)
            return 2
        }
        let runtime = RuntimeManager()
        let gateway = GatewayManager(runtime: runtime)
        do {
            switch self {
            case .terminal:
                return await TerminalCommand.run(Array(ProcessInfo.processInfo.arguments.dropFirst(2)))
            case .retiredInstallTerminal:
                fputs("Desktop no longer installs a terminal shortcut. Use Open in Browser or install the nanobot CLI separately.\n", stderr)
                return 2
            case .removeTerminal: try TerminalRegistration().remove()
            case .bootstrap: try await runtime.bootstrap()
            case .verify, .repair: try await runtime.bootstrap(force: true)
            case .start: try await gateway.start()
            case .stop: try await gateway.stop()
            case .restart: try await gateway.restart()
            case .updateMain: print(try await runtime.localMain())
            case .status:
                let running = await gateway.isHealthy()
                print(running ? "running" : "stopped")
                return running ? 0 : 3
            }
            return 0
        } catch {
            fputs("Nanobot Desktop: \(error.localizedDescription)\n", stderr)
            return 1
        }
    }
}
