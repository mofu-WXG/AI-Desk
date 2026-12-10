import Darwin
import Foundation

enum VoiceDiagFormatter {
    /// Encodes a zero-transcript-content diagnostic record as a single JSONL line.
    /// Raw spoken text is NEVER accepted or written to disk; only lengths, states,
    /// timings, segment spans, and error codes are logged.
    static func encodeLine(event: String, fields: [String: Any], now: Date = Date()) -> Data? {
        var payload = fields
        payload["ts"] = isoTimestamp(now)
        payload["event"] = event
        guard JSONSerialization.isValidJSONObject(payload),
              var data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
            return nil
        }
        data.append(0x0A)
        return data
    }

    static func isoTimestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
}

/// Asynchronous, non-blocking, 0600-protected rotating JSONL logger for read-only voice telemetry.
/// Never logs raw transcript text and never alters audio capture, pre-roll, recognition, or playback behavior.
final class VoiceDiagnosticLogger: @unchecked Sendable {
    static let defaultBaseDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    static let defaultRelativeDirectories: [String] = [".ai-desk", "logs"]
    static let defaultFileName = "voice-diag.jsonl"

    private let baseDirectory: URL
    private let relativeDirectories: [String]
    private let fileName: String
    private let maxBytes: Int
    private let queue = DispatchQueue(label: "com.mofu-wxg.ai-desk.voice-diag", qos: .utility)

    init(
        baseDirectory: URL = VoiceDiagnosticLogger.defaultBaseDirectory,
        relativeDirectories: [String] = VoiceDiagnosticLogger.defaultRelativeDirectories,
        fileName: String = VoiceDiagnosticLogger.defaultFileName,
        maxBytes: Int = 2 * 1024 * 1024
    ) {
        self.baseDirectory = baseDirectory
        self.relativeDirectories = relativeDirectories
        self.fileName = fileName
        self.maxBytes = max(4_096, maxBytes)
    }

    func log(event: String, fields: [String: Any]) {
        guard let line = VoiceDiagFormatter.encodeLine(event: event, fields: fields) else { return }
        queue.async { [baseDirectory, relativeDirectories, fileName, maxBytes] in
            Self.appendSafe(
                line,
                baseDirectory: baseDirectory,
                relativeDirectories: relativeDirectories,
                fileName: fileName,
                maxBytes: maxBytes
            )
        }
    }

    func flushForTesting() {
        queue.sync {}
    }

    private static func ensureOwnedRegularDirectory(_ path: String) -> Bool {
        var st = stat()
        if lstat(path, &st) == 0 {
            // Reject symlinks or directories owned by another user.
            return (st.st_mode & S_IFMT) == S_IFDIR && st.st_uid == getuid()
        }
        guard errno == ENOENT else { return false }
        guard mkdir(path, 0o700) == 0 || errno == EEXIST else { return false }
        guard lstat(path, &st) == 0 else { return false }
        return (st.st_mode & S_IFMT) == S_IFDIR && st.st_uid == getuid()
    }

    private static func appendSafe(
        _ data: Data,
        baseDirectory: URL,
        relativeDirectories: [String],
        fileName: String,
        maxBytes: Int
    ) {
        guard baseDirectory.isFileURL,
              !fileName.isEmpty,
              !fileName.contains("/"),
              !fileName.contains("\0"),
              fileName != ".",
              fileName != ".." else {
            return
        }

        // Validate base directory and every relative directory component with lstat (no symlink traversal).
        var currentURL = baseDirectory
        var baseStat = stat()
        guard lstat(currentURL.path, &baseStat) == 0,
              (baseStat.st_mode & S_IFMT) == S_IFDIR else {
            return
        }
        for component in relativeDirectories {
            guard !component.isEmpty, !component.contains("/"), !component.contains("\0"),
                  component != ".", component != ".." else {
                return
            }
            currentURL = currentURL.appendingPathComponent(component, isDirectory: true)
            guard ensureOwnedRegularDirectory(currentURL.path) else {
                return
            }
        }

        let dirFD = open(currentURL.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard dirFD >= 0 else { return }
        defer { close(dirFD) }

        var dirStat = stat()
        guard fstat(dirFD, &dirStat) == 0,
              (dirStat.st_mode & S_IFMT) == S_IFDIR,
              dirStat.st_uid == getuid() else {
            return
        }

        // Check existing destination file via dirFD without following symlinks.
        var lst = stat()
        if fstatat(dirFD, fileName, &lst, AT_SYMLINK_NOFOLLOW) == 0 {
            guard (lst.st_mode & S_IFMT) == S_IFREG, lst.st_uid == getuid() else { return }
            if Int(lst.st_size) >= maxBytes {
                guard rotateFile(dirFD: dirFD, fileName: fileName) else {
                    // Fail closed: stop appending if rotation fails so log size stays bounded.
                    return
                }
            }
        } else if errno != ENOENT {
            return
        }

        let fd = openat(dirFD, fileName, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        defer { close(fd) }

        var fst = stat()
        guard fstat(fd, &fst) == 0,
              (fst.st_mode & S_IFMT) == S_IFREG,
              fst.st_uid == getuid(),
              fchmod(fd, 0o600) == 0,
              fstat(fd, &fst) == 0,
              (fst.st_mode & 0o777) == 0o600 else {
            return
        }

        data.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.baseAddress else { return }
            var written = 0
            while written < data.count {
                let count = write(fd, base.advanced(by: written), data.count - written)
                if count < 0 {
                    if errno == EINTR { continue }
                    break
                }
                if count == 0 { break }
                written += count
            }
        }
    }

    private static func rotateFile(dirFD: Int32, fileName: String) -> Bool {
        let backupName = fileName + ".1"
        var st = stat()
        if fstatat(dirFD, backupName, &st, AT_SYMLINK_NOFOLLOW) == 0 {
            guard (st.st_mode & S_IFMT) == S_IFREG,
                  st.st_uid == getuid(),
                  unlinkat(dirFD, backupName, 0) == 0 else {
                return false
            }
        } else if errno != ENOENT {
            return false
        }
        return renameat(dirFD, fileName, dirFD, backupName) == 0
    }
}
