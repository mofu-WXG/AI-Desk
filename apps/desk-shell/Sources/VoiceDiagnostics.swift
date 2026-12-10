import Darwin
import Foundation

enum VoiceDiagFormatter {
    static let maxPreviewChars = 80

    static func containsMemoContent(_ text: String?) -> Bool {
        guard let text else { return false }
        let cleaned = VoiceTextCleaner.clean(text, maxLength: nil)
        return VoiceMemoCapture.matches(cleaned) || cleaned.contains("记一条备忘")
    }

    /// Produces a safe, compact preview for local diagnostic logging.
    /// Private memo sessions must NEVER emit raw transcript content.
    static func safePreview(_ text: String?, redacted: Bool) -> String? {
        guard let text else { return nil }
        let cleaned = VoiceTextCleaner.clean(text, maxLength: nil)
        guard !cleaned.isEmpty else { return nil }
        if redacted {
            return "[redacted:\(cleaned.count)]"
        }
        if cleaned.count <= maxPreviewChars {
            return cleaned
        }
        return String(cleaned.prefix(maxPreviewChars)) + "…"
    }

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
/// Never alters audio capture, pre-roll, recognition, or playback behavior.
final class VoiceDiagnosticLogger: @unchecked Sendable {
    static let defaultURL: URL = {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".ai-desk", isDirectory: true)
            .appendingPathComponent("logs", isDirectory: true)
            .appendingPathComponent("voice-diag.jsonl", isDirectory: false)
    }()

    private let fileURL: URL
    private let maxBytes: Int
    private let queue = DispatchQueue(label: "com.mofu-wxg.ai-desk.voice-diag", qos: .utility)

    init(fileURL: URL = VoiceDiagnosticLogger.defaultURL, maxBytes: Int = 2 * 1024 * 1024) {
        self.fileURL = fileURL
        self.maxBytes = max(4_096, maxBytes)
    }

    func log(event: String, fields: [String: Any]) {
        guard let line = VoiceDiagFormatter.encodeLine(event: event, fields: fields) else { return }
        queue.async { [fileURL, maxBytes] in
            Self.appendSafe(line, to: fileURL, maxBytes: maxBytes)
        }
    }

    func flushForTesting() {
        queue.sync {}
    }

    private static func appendSafe(_ data: Data, to url: URL, maxBytes: Int) {
        guard url.isFileURL else { return }
        let dirURL = url.deletingLastPathComponent()
        let path = url.path
        guard !path.isEmpty, !path.contains("\0") else { return }

        do {
            try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            return
        }

        // Refuse to follow a symlink at the destination path.
        var lst = stat()
        if lstat(path, &lst) == 0 {
            guard (lst.st_mode & S_IFMT) == S_IFREG, lst.st_uid == getuid() else { return }
            if Int(lst.st_size) >= maxBytes {
                rotateFile(at: url)
            }
        }

        let fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        defer { close(fd) }

        var fst = stat()
        guard fstat(fd, &fst) == 0,
              (fst.st_mode & S_IFMT) == S_IFREG,
              fst.st_uid == getuid() else {
            return
        }
        _ = fchmod(fd, 0o600)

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

    private static func rotateFile(at url: URL) {
        let backupURL = URL(fileURLWithPath: url.path + ".1")
        var st = stat()
        if lstat(backupURL.path, &st) == 0 {
            // Only unlink regular files owned by current user.
            if (st.st_mode & S_IFMT) == S_IFREG && st.st_uid == getuid() {
                unlink(backupURL.path)
            } else {
                return
            }
        }
        _ = rename(url.path, backupURL.path)
    }
}
