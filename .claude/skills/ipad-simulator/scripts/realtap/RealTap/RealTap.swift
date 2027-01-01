// pattern: Imperative Shell
// Plays the steps realtap.py hands over in STEPS against the simulator's
// Safari, with UIKit's own touches. realtap.py documents the steps.
import XCTest

final class RealTap: XCTestCase {
  let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")

  func find(_ words: String) -> XCUIElement? {
    let says = NSPredicate(format:
      "label CONTAINS %@ OR placeholderValue CONTAINS %@ OR value CONTAINS %@",
      words, words, words)
    let web = safari.webViews
    for _ in 0..<40 {
      for kind in [web.textViews, web.textFields, web.secureTextFields,
                   web.buttons, web.links, web.staticTexts] {
        let found = kind.matching(says).firstMatch
        if found.exists { return found }
      }
      usleep(250_000)
    }
    return nil
  }

  func testSteps() throws {
    continueAfterFailure = false
    let json = ProcessInfo.processInfo.environment["STEPS"] ?? "[]"
    let steps = try JSONDecoder().decode([[String]].self, from: Data(json.utf8))
    safari.launch()
    for step in steps {
      let arg = step.count > 1 ? step[1] : ""
      switch step[0] {
      case "open": XCUIDevice.shared.system.open(URL(string: arg)!)
      case "tap":
        guard let it = find(arg) else {
          return XCTFail("nothing on the page says \"\(arg)\"")
        }
        it.tap()
      case "click":
        guard let it = find(arg) else {
          return XCTFail("nothing on the page says \"\(arg)\"")
        }
        it.click()
      case "type": safari.typeText(arg)
      case "wait": Thread.sleep(forTimeInterval: Double(arg)!)
      case "rotate":
        XCUIDevice.shared.orientation =
          arg == "landscape" ? .landscapeLeft : .portrait
      case "shot":
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = arg
        shot.lifetime = .keepAlways
        add(shot)
      default: XCTFail("no such step: \(step)")
      }
    }
    XCUIDevice.shared.orientation = .portrait
  }
}
