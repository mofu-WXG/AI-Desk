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

    private static func isSafeAncestorDir(_ st: stat, uid: uid_t) -> Bool {
        guard (st.st_mode & S_IFMT) == S_IFDIR else { return false }
        guard st.st_uid == 0 || st.st_uid == uid else { return false }
        if (st.st_mode & (S_IWGRP | S_IWOTH)) != 0 {
            return st.st_uid == 0 && (st.st_mode & S_ISVTX) != 0
        }
        return true
    }

    /// Walks and validates EVERY directory level starting from `/` using descriptor-relative
    /// openat/mkdirat with O_NOFOLLOW + fstat ownership/permission checks to prevent symlink TOCTOU.
    private static func openSafeDirectoryFD(baseDirectory: URL, relativeDirectories: [String]) -> Int32? {
        guard baseDirectory.isFileURL else { return nil }
        let basePath = baseDirectory.path
        guard basePath.hasPrefix("/"), !basePath.contains("\0") else { return nil }

        let baseComponents = basePath.split(separator: "/").map(String.init)
        guard !baseComponents.isEmpty else { return nil }

        let uid = getuid()
        var currentFD = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard currentFD >= 0 else { return nil }

        for (index, component) in baseComponents.enumerated() {
            guard !component.isEmpty,
                  !component.contains("\0"),
                  component != ".",
                  component != ".." else {
                close(currentFD)
                return nil
            }
            var parentStat = stat()
            guard fstat(currentFD, &parentStat) == 0, isSafeAncestorDir(parentStat, uid: uid) else {
                close(currentFD)
                return nil
            }
            let nextFD = openat(currentFD, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
            close(currentFD)
            guard nextFD >= 0 else { return nil }
            var nextStat = stat()
            let isBaseLeaf = index == baseComponents.count - 1
            guard fstat(nextFD, &nextStat) == 0,
                  (isBaseLeaf
                    ? ((nextStat.st_mode & S_IFMT) == S_IFDIR && nextStat.st_uid == uid && (nextStat.st_mode & (S_IWGRP | S_IWOTH)) == 0)
                    : isSafeAncestorDir(nextStat, uid: uid)) else {
                close(nextFD)
                return nil
            }
            currentFD = nextFD
        }

        for component in relativeDirectories {
            guard !component.isEmpty,
                  !component.contains("/"),
                  !component.contains("\0"),
                  component != ".",
                  component != ".." else {
                close(currentFD)
                return nil
            }
            var nextFD = openat(currentFD, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
            if nextFD < 0 && errno == ENOENT {
                if mkdirat(currentFD, component, 0o700) == 0 || errno == EEXIST {
                    nextFD = openat(currentFD, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
                }
            }
            close(currentFD)
            guard nextFD >= 0 else { return nil }
            var nextStat = stat()
            guard fstat(nextFD, &nextStat) == 0,
                  (nextStat.st_mode & S_IFMT) == S_IFDIR,
                  nextStat.st_uid == uid,
                  (nextStat.st_mode & (S_IWGRP | S_IWOTH)) == 0 else {
                close(nextFD)
                return nil
            }
            currentFD = nextFD
        }
        return currentFD
    }

    private static func appendSafe(
        _ data: Data,
        baseDirectory: URL,
        relativeDirectories: [String],
        fileName: String,
        maxBytes: Int
    ) {
        guard !fileName.isEmpty,
              !fileName.contains("/"),
              !fileName.contains("\0"),
              fileName != ".",
              fileName != ".." else {
            return
        }

        guard let dirFD = openSafeDirectoryFD(baseDirectory: baseDirectory, relativeDirectories: relativeDirectories) else {
            return
        }
        defer { close(dirFD) }

        let uid = getuid()
        var lst = stat()
        if fstatat(dirFD, fileName, &lst, AT_SYMLINK_NOFOLLOW) == 0 {
            guard (lst.st_mode & S_IFMT) == S_IFREG,
                  lst.st_nlink == 1,
                  lst.st_uid == uid else { return }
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
              fst.st_nlink == 1,
              fst.st_uid == uid,
              fchmod(fd, 0o600) == 0,
              fstat(fd, &fst) == 0,
              fst.st_nlink == 1,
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
        let uid = getuid()
        // Open the active log with O_NOFOLLOW and tighten permissions to 0600 on the open FD
        // BEFORE renaming it to .1 so archived logs never retain loose (e.g. 0644) permissions.
        let activeFD = openat(dirFD, fileName, O_RDONLY | O_NOFOLLOW, 0)
        guard activeFD >= 0 else { return false }
        defer { close(activeFD) }

        var activeStat = stat()
        guard fstat(activeFD, &activeStat) == 0,
              (activeStat.st_mode & S_IFMT) == S_IFREG,
              activeStat.st_nlink == 1,
              activeStat.st_uid == uid,
              fchmod(activeFD, 0o600) == 0,
              fstat(activeFD, &activeStat) == 0,
              activeStat.st_nlink == 1,
              (activeStat.st_mode & 0o777) == 0o600 else {
            return false
        }

        var dirActiveStat = stat()
        guard fstatat(dirFD, fileName, &dirActiveStat, AT_SYMLINK_NOFOLLOW) == 0,
              dirActiveStat.st_dev == activeStat.st_dev,
              dirActiveStat.st_ino == activeStat.st_ino,
              dirActiveStat.st_nlink == 1 else {
            return false
        }

        let backupName = fileName + ".1"
        var st = stat()
        if fstatat(dirFD, backupName, &st, AT_SYMLINK_NOFOLLOW) == 0 {
            guard (st.st_mode & S_IFMT) == S_IFREG,
                  st.st_nlink == 1,
                  st.st_uid == uid,
                  unlinkat(dirFD, backupName, 0) == 0 else {
                return false
            }
        } else if errno != ENOENT {
            return false
        }
        return renameat(dirFD, fileName, dirFD, backupName) == 0
    }
}
