import Darwin
@testable import OrcaComputerUseMacOSCore
import XCTest

final class AgentPeerPolicyTests: XCTestCase {
    private let token = String(repeating: "a1", count: 32)

    private func peer(_ path: String, uid: uid_t = getuid()) -> AgentPeer {
        AgentPeer(uid: uid, pid: 100, executablePath: path)
    }

    private func isAdmitted(_ peer: AgentPeer?, token given: String?) -> Bool {
        isAuthenticatedAgentSession(expectedToken: token, requestToken: given, authorizedPeer: AgentPeerPolicy.isAuthorized(peer))
    }

    func testOwnBinariesWithTheTokenAreAdmitted() {
        for name in ["OrcaLite", "orca-lite", "orca-lite-daemon"] {
            XCTAssertTrue(isAdmitted(peer("/x/OrcaLite.app/Contents/MacOS/\(name)"), token: token), name)
        }
    }

    func testAnotherUserIsRefusedEvenWithTheTokenAndBinary() {
        XCTAssertFalse(isAdmitted(peer("/x/orca-lite", uid: getuid() + 1), token: token))
        XCTAssertFalse(isAdmitted(peer("/x/orca-lite", uid: 0), token: token))
        XCTAssertFalse(isAdmitted(nil, token: token))
    }

    func testAWrongTokenIsRefused() {
        let own = peer("/x/orca-lite")
        for wrong in [nil, "", String(token.dropLast()), token + "0", String(token.dropLast()) + "0"] {
            XCTAssertFalse(isAdmitted(own, token: wrong), wrong ?? "nil")
        }
    }

    func testOtherProgramsOfTheSameUserAreRefused() {
        for path in [
            "/usr/bin/python3", "/usr/bin/nc", "/Applications/Orca.app/Contents/MacOS/Orca", "/x/Electron",
            "/x/orca-lite/evil", "/x/orca-lite-evil", "/x/ORCA-LITE", "/x/OrcaLite Helper", ""
        ] {
            XCTAssertFalse(isAdmitted(peer(path), token: token), path)
        }
    }

    func testTheKernelNamesTheRealPeerOfASocket() throws {
        var fds: [Int32] = [-1, -1]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { fds.forEach { close($0) } }
        let peer = try XCTUnwrap(AgentPeer(socket: fds[0]))
        XCTAssertEqual(peer.uid, getuid())
        XCTAssertEqual(peer.pid, getpid())
        XCTAssertFalse(AgentPeerPolicy.isAuthorized(peer), "the test runner is not one of our programs")
        XCTAssertNil(AgentPeer(socket: -1))
    }

    func testOnlyAPrivateAndLongEnoughTokenFileIsRead() throws {
        let path = NSTemporaryDirectory() + "token-\(UUID().uuidString)"
        defer { unlink(path) }
        try Data(token.utf8).write(to: URL(fileURLWithPath: path))
        chmod(path, 0o644)
        XCTAssertNil(AgentToken.read(path: path), "readable by others")
        chmod(path, 0o600)
        XCTAssertEqual(AgentToken.read(path: path), token)
        try Data("short".utf8).write(to: URL(fileURLWithPath: path))
        XCTAssertNil(AgentToken.read(path: path), "too short")
        let link = path + ".link"
        symlink(path, link)
        defer { unlink(link) }
        XCTAssertNil(AgentToken.read(path: link), "a link")
    }

    func testOnlyAReleaseSignedHelperRequiresItsOwnTeam() {
        func required(_ team: String?, hardened: Bool) -> String? {
            AgentPeerPolicy.requiredPeerTeamIdentifier(helperTeamIdentifier: team, helperHasHardenedRuntime: hardened)
        }
        XCTAssertEqual(required("TEAM123456", hardened: true), "TEAM123456")
        XCTAssertNil(required("TEAM123456", hardened: false))
        XCTAssertNil(required(nil, hardened: true))
        XCTAssertNil(required("", hardened: true))
    }
}
