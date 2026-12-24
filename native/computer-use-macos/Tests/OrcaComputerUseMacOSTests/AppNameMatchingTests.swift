@testable import OrcaComputerUseMacOSCore
import XCTest

final class AppNameMatchingTests: XCTestCase {
    func testBundledCLICannotMasqueradeAsTheRunningGUI() {
        for executable in ["orca-lite", "orca-lite-daemon", "orca-computer-use-macos"] {
            XCTAssertFalse(AppNameMatching.matches(name: "OrcaLite", bundleID: "com.seokminko.orca-lite", executable: executable, query: "OrcaLite"))
            XCTAssertFalse(AppNameMatching.matches(name: "OrcaLite", bundleID: "com.seokminko.orca-lite", executable: executable, query: "com.seokminko.orca-lite"))
        }
        XCTAssertTrue(AppNameMatching.matches(name: "OrcaLite", bundleID: nil, executable: "OrcaLite", query: "orcalite"))
        XCTAssertTrue(AppNameMatching.matches(name: "Example", bundleID: "dev.test", executable: nil, query: "DEV.TEST"))
    }
}
