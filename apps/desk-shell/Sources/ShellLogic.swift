import Foundation

enum DeskRightPanel: String, CaseIterable, Sendable {
    case hostMetrics = "host_metrics"
    case modelUsage = "model_usage"
    case smartHome = "smart_home"

    var next: Self {
        let all = Self.allCases
        guard let index = all.firstIndex(of: self) else { return .hostMetrics }
        return all[(index + 1) % all.count]
    }
}

enum DeskPanelMode: Equatable, Sendable {
    case automatic
    case locked(DeskRightPanel)

    func afterSteppingNext() -> Self {
        switch self {
        case .automatic:
            .automatic
        case .locked(let panel):
            .locked(panel.next)
        }
    }
}

enum DeskStageView: String, Codable, Equatable, Sendable {
    case normal, posture
}

enum DeskPanelCommand: Equatable, Sendable {
    case setMode(DeskPanelMode)
    case next
    case setStageView(DeskStageView)
    case toggleStageView

    var javaScript: String {
        let bridge: String
        let guardExpr: String
        let action: String
        switch self {
        case .setMode(.automatic):
            bridge = "__aiDeskPanelControl"
            guardExpr = "typeof control.setAutoRotate === \"function\""
            action = "control.setAutoRotate(true);"
        case .setMode(.locked(let panel)):
            bridge = "__aiDeskPanelControl"
            guardExpr = "typeof control.setPanel === \"function\" && typeof control.setAutoRotate === \"function\""
            action = "control.setPanel(\"\(panel.rawValue)\"); control.setAutoRotate(false);"
        case .next:
            bridge = "__aiDeskPanelControl"
            guardExpr = "typeof control.next === \"function\""
            action = "control.next();"
        case .setStageView(let view):
            bridge = "__aiDeskStageControl"
            guardExpr = "typeof control.setView === \"function\""
            action = "control.setView(\"\(view.rawValue)\");"
        case .toggleStageView:
            bridge = "__aiDeskStageControl"
            guardExpr = "typeof control.toggle === \"function\""
            action = "control.toggle();"
        }
        return """
        (() => {
            const control = window.\(bridge);
            if (!control || !(\(guardExpr))) return false;
            \(action)
            return true;
        })()
        """
    }
}

struct LoopbackOrigin: Equatable, Sendable {
    let host: String
    let port: Int

    private init?(components: URLComponents, requireExplicitPort: Bool) {
        guard components.scheme?.lowercased() == "http",
              let host = components.percentEncodedHost?.lowercased(),
              host == "127.0.0.1" || host == "localhost",
              components.user == nil, components.password == nil,
              !requireExplicitPort || components.port != nil else {
            return nil
        }
        let port = components.port ?? 80
        guard (1...65_535).contains(port) else { return nil }
        self.host = host
        self.port = port
    }

    static func target(from value: String) -> (url: URL, origin: Self)? {
        guard let components = URLComponents(string: value, encodingInvalidCharacters: false),
              let origin = Self(components: components, requireExplicitPort: true),
              let url = components.url else { return nil }
        return (url, origin)
    }

    func allowsNavigation(to url: URL?) -> Bool {
        guard let url, let components = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
            return false
        }
        return Self(components: components, requireExplicitPort: false) == self
    }
}

struct ShellConfiguration {
    static let defaultURL = "http://127.0.0.1:4170/desk"
    static let defaultDisplayName = "Wokyis"

    let targetURL: URL
    let origin: LoopbackOrigin
    let displayName: String
    let kiosk: Bool
    let checkOnly: Bool

    var consoleURL: URL {
        URL(string: "/console", relativeTo: targetURL)!.absoluteURL
    }

    enum Error: Swift.Error, CustomStringConvertible {
        case invalidOption
        case missingValue(String)
        case invalidURL
        case invalidDisplay

        var description: String {
            switch self {
            case .invalidOption:
                "不支持的参数。可用参数为 --url、--display、--kiosk、--fullscreen、--check-config。"
            case .missingValue(let option):
                "\(option) 需要一个值。"
            case .invalidURL:
                "URL 必须使用 http://127.0.0.1:<port>/ 或 http://localhost:<port>/。"
            case .invalidDisplay:
                "目标屏幕名称不能为空。"
            }
        }
    }

    init(arguments: [String], environment: [String: String]) throws {
        var urlValue = environment["AI_DESK_URL"] ?? Self.defaultURL
        var displayName = environment["AI_DESK_DISPLAY_NAME"] ?? Self.defaultDisplayName
        var kiosk = false
        var checkOnly = false
        var idx = 0
        while idx < arguments.count {
            let option = arguments[idx]
            idx += 1
            if option.hasPrefix("-psn_") {
                continue
            }
            if option.hasPrefix("-NS") || option.hasPrefix("-Apple") {
                if idx < arguments.count, !arguments[idx].hasPrefix("-") {
                    idx += 1
                }
                continue
            }
            switch option {
            case "--url", "--display":
                guard idx < arguments.count, !arguments[idx].hasPrefix("--") else {
                    throw Error.missingValue(option)
                }
                let value = arguments[idx]
                idx += 1
                if option == "--url" {
                    urlValue = value
                } else {
                    displayName = value
                }
            case "--kiosk", "--fullscreen":
                kiosk = true
            case "--check-config":
                checkOnly = true
            default:
                throw Error.invalidOption
            }
        }

        guard let target = LoopbackOrigin.target(from: urlValue) else { throw Error.invalidURL }
        displayName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !displayName.isEmpty else { throw Error.invalidDisplay }

        self.targetURL = target.url
        self.origin = target.origin
        self.displayName = displayName
        self.kiosk = kiosk
        self.checkOnly = checkOnly
    }
}

struct DeskDisplay {
    let id: UInt32
    let name: String
    let isPrimary: Bool
}

enum DeskPlacement {
    static func select(from displays: [DeskDisplay], matching name: String, preferredID: UInt32? = nil) -> DeskDisplay? {
        if let preferredID, let preferred = displays.first(where: { $0.id == preferredID }) {
            return preferred
        }
        let matches = displays.filter { $0.name.localizedCaseInsensitiveContains(name) }
        return matches.first { !$0.isPrimary }
            ?? matches.first
            ?? displays.first { !$0.isPrimary }
            ?? displays.first
    }

    static func defaultsToFullScreen(on display: DeskDisplay, screenCount: Int, kiosk: Bool) -> Bool {
        kiosk || (screenCount > 1 && !display.isPrimary)
    }
}

struct ReconnectBackoff {
    private static let maximumDelay = 30
    private var delay = 2

    mutating func nextDelay() -> Int {
        let currentDelay = delay
        delay = min(delay * 2, Self.maximumDelay)
        return currentDelay
    }

    mutating func reset() {
        self = Self()
    }
}

enum DisplaySleepReleaseResult: Equatable, Sendable {
    case released
    case notFound
    case transientFailure
}

enum DisplaySleepPolicy {
    static let defaultsKey = "aiDesk.preventDisplaySleep"

    static func loadPreference(from defaults: UserDefaults = .standard) -> Bool {
        guard defaults.object(forKey: defaultsKey) != nil else { return true }
        return defaults.bool(forKey: defaultsKey)
    }

    static func savePreference(_ enabled: Bool, to defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: defaultsKey)
    }

    static func shouldHoldAssertion(enabled: Bool, windowVisible: Bool, hasConnectedDisplay: Bool) -> Bool {
        enabled && windowVisible && hasConnectedDisplay
    }

    static func menuTitle(enabled: Bool, eligible: Bool, active: Bool) -> String {
        if enabled && eligible && !active {
            return "防止显示器休眠（未生效）"
        }
        return "防止显示器休眠"
    }
}

struct DisplaySleepAssertionState {
    private(set) var assertionID: UInt32?
    var isActive: Bool { assertionID != nil }

    mutating func sync(
        shouldHold: Bool,
        refresh: Bool,
        create: () -> UInt32?,
        release: (UInt32) -> DisplaySleepReleaseResult
    ) {
        if !shouldHold {
            releaseIfNeeded(release: release)
            return
        }
        if refresh {
            // Never discard a live assertion ID on a transient IPC failure; wait until
            // powerd confirms release or absence before creating a replacement.
            if !releaseIfNeeded(release: release) {
                return
            }
        }
        guard assertionID == nil else { return }
        assertionID = create()
    }

    @discardableResult
    mutating func releaseIfNeeded(release: (UInt32) -> DisplaySleepReleaseResult) -> Bool {
        guard let current = assertionID else { return true }
        switch release(current) {
        case .released, .notFound:
            assertionID = nil
            return true
        case .transientFailure:
            return false
        }
    }
}
