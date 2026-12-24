import CryptoKit
import Foundation

/// Finds an element again in a new helper process. Each command runs in its own process, so the
/// accessibility objects behind an earlier snapshot are gone and only what they looked like remains.
public enum ElementRebinding {
    public struct Mark: Equatable, Sendable {
        public let index: Int
        public let digest: String

        public init(index: Int, digest: String) {
            self.index = index
            self.digest = digest
        }
    }

    /// A digest, so the text of a window is never written to disk.
    public static func digest(_ signature: String) -> String {
        SHA256.hash(data: Data(signature.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// Both lists are in tree order. Nil means the element cannot be told apart with certainty any more.
    public static func resolve(index: Int, earlier: [Mark], current: [Mark]) -> Int? {
        guard let wanted = earlier.first(where: { $0.index == index }) else { return nil }
        let before = earlier.filter { $0.digest == wanted.digest }
        let now = current.filter { $0.digest == wanted.digest }
        guard before.count == now.count, let position = before.firstIndex(of: wanted) else { return nil }
        // Look-alikes are only told apart by their place, which holds only while nothing else moved.
        guard before.count == 1 || earlier.map(\.digest) == current.map(\.digest) else { return nil }
        return now[position].index
    }
}
