import Foundation

public enum AppNameMatching {
    public static func matches(name: String, bundleID: String?, executable: String?, query: String) -> Bool {
        // Launch Services can give every binary in a bundle the same display name and ID.
        if let executable, ["orca-lite", "orca-lite-daemon", "orca-computer-use-macos"].contains(executable) {
            return false
        }
        return name.caseInsensitiveCompare(query) == .orderedSame ||
            bundleID?.caseInsensitiveCompare(query) == .orderedSame
    }
}
