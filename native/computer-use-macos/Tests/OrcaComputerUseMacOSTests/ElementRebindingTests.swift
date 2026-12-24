import OrcaComputerUseMacOSCore
import XCTest

final class ElementRebindingTests: XCTestCase {
    private func marks(_ text: String, from first: Int = 0) -> [ElementRebinding.Mark] {
        text.enumerated().map { .init(index: first + $0.offset, digest: String($0.element)) }
    }

    func testFollowsAUniqueElementThatMoved() {
        XCTAssertEqual(ElementRebinding.resolve(index: 2, earlier: marks("wab"), current: marks("wxab")), 3)
    }

    func testNeverGuessesBetweenLookAlikesOnceTheWindowChanged() {
        XCTAssertEqual(ElementRebinding.resolve(index: 2, earlier: marks("wrr"), current: marks("wrr", from: 10)), 12)
        XCTAssertNil(ElementRebinding.resolve(index: 2, earlier: marks("wrr"), current: marks("wrrr")))
        XCTAssertNil(ElementRebinding.resolve(index: 2, earlier: marks("wrr"), current: marks("wrxr")))
    }

    func testRefusesAnElementThatIsGoneOrWasNeverShown() {
        XCTAssertNil(ElementRebinding.resolve(index: 1, earlier: marks("wa"), current: marks("wb")))
        XCTAssertNil(ElementRebinding.resolve(index: 9, earlier: marks("wa"), current: marks("wa")))
    }

    func testDigestHidesTheText() {
        XCTAssertEqual(ElementRebinding.digest("AXButton Save").count, 16)
        XCTAssertNotEqual(ElementRebinding.digest("a"), ElementRebinding.digest("b"))
    }
}
