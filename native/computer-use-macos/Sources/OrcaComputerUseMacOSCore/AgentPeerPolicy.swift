import Darwin
import Foundation

/// Who is on the other end of a socket, as the kernel reports it.
public struct AgentPeer: Equatable, Sendable {
    public let uid: uid_t
    public let pid: pid_t
    public let executablePath: String

    public init(uid: uid_t, pid: pid_t, executablePath: String) {
        self.uid = uid
        self.pid = pid
        self.executablePath = executablePath
    }

    public init?(socket fd: Int32) {
        var uid = uid_t.max
        var gid = gid_t.max
        guard getpeereid(fd, &uid, &gid) == 0 else { return nil }
        var pid = pid_t(0)
        var length = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0, pid > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let count = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        guard count > 0, let path = String(bytes: buffer.prefix(Int(count)), encoding: .utf8) else { return nil }
        self.init(uid: uid, pid: pid, executablePath: path)
    }
}

/// Which local processes may drive this helper. The token is checked separately, on every request.
public enum AgentPeerPolicy {
    public static let allowedExecutables: Set<String> = ["OrcaLite", "orca-lite", "orca-lite-daemon"]

    public static func isAuthorized(_ peer: AgentPeer?, ownUID: uid_t = getuid()) -> Bool {
        guard let peer, peer.uid == ownUID else { return false }
        return allowedExecutables.contains((peer.executablePath as NSString).lastPathComponent)
    }

    /// The Team ID a peer must carry, or nil for a build that is not signed for release.
    public static func requiredPeerTeamIdentifier(
        helperTeamIdentifier: String?,
        helperHasHardenedRuntime: Bool
    ) -> String? {
        // Why hardened runtime and not the Team ID alone: a local build may sign the helper with a
        // development identity while its peer stays ad-hoc. Only release signing adds the runtime.
        guard helperHasHardenedRuntime,
              let helperTeamIdentifier,
              !helperTeamIdentifier.isEmpty
        else {
            return nil
        }
        return helperTeamIdentifier
    }
}

public enum AgentToken {
    public static let minimumBytes = 32

    /// Reads a token only its owner can read; anything weaker is refused.
    public static func read(path: String) -> String? {
        let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0,
              info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o077 == 0,
              info.st_uid == getuid(),
              let data = try? file.read(upToCount: 4096),
              let token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              token.utf8.count >= minimumBytes
        else {
            return nil
        }
        return token
    }

    /// Takes the same time wherever the first difference is.
    public static func matches(_ given: String?, expected: String) -> Bool {
        let given = Array((given ?? "").utf8)
        let expected = Array(expected.utf8)
        guard given.count == expected.count, !expected.isEmpty else { return false }
        return zip(given, expected).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}
