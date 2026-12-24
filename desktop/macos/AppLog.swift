import Darwin
import Foundation

enum AppLog {
    private static let lock = NSLock()

    static func error(_ message: String, _ error: Error) {
        write("\(message): \(type(of: error)) (\((error as NSError).code))")
    }

    static func write(_ message: String) {
        lock.lock()
        defer { lock.unlock() }
        do {
            try AppPaths.ensureDirectories()
            let logs = open(AppPaths.logs.path, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard logs >= 0 else { return }
            defer { close(logs) }
            let flags = O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK
            let fd = openat(logs, AppPaths.desktopLog.lastPathComponent, flags, S_IRUSR | S_IWUSR)
            guard fd >= 0 else { return }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { return }
            try handle.write(contentsOf: Data("\(Date().ISO8601Format()) \(message)\n".utf8))
        } catch {
            fputs("nanobot desktop logging failed.\n", stderr)
        }
    }
}
