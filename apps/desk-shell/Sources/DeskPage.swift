import AppKit
import WebKit

@MainActor
final class DeskPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    static let background = NSColor(srgbRed: 12 / 255, green: 17 / 255, blue: 14 / 255, alpha: 1)

    let view = NSView()
    private let configuration: ShellConfiguration
    private let webView: WKWebView
    private let placeholder = NSTextField(wrappingLabelWithString: "正在连接本地 AI Desk…")
    private var navigation: WKNavigation?
    private var reconnectTask: Task<Void, Never>?
    private var backoff = ReconnectBackoff()
    private var selectedPanelMode: DeskPanelMode?
    private var panelModeTask: Task<Void, Never>?
    private var stageViewTask: Task<Void, Never>?

    var onPageReady: (() -> Void)?
    var panelMode: DeskPanelMode { selectedPanelMode ?? .automatic }
    var canSwitchPanel: Bool {
        navigation == nil && !webView.isHidden && configuration.origin.allowsNavigation(to: webView.url)
    }

    init(configuration: ShellConfiguration) {
        self.configuration = configuration
        let webConfiguration = WKWebViewConfiguration()
        webConfiguration.websiteDataStore = .nonPersistent()
        webView = WKWebView(frame: .zero, configuration: webConfiguration)
        super.init()

        view.wantsLayer = true
        view.layer?.backgroundColor = Self.background.cgColor
        webView.underPageBackgroundColor = Self.background
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isHidden = true
        view.addSubview(webView)

        placeholder.alignment = .center
        placeholder.font = .systemFont(ofSize: 20, weight: .medium)
        placeholder.textColor = NSColor(srgbRed: 0.82, green: 0.87, blue: 0.84, alpha: 1)
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(placeholder)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            placeholder.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            placeholder.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            placeholder.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -32),
        ])
    }

    func reload() {
        backoff.reset()
        if !placeholder.isHidden {
            placeholder.stringValue = "正在连接本地 AI Desk…"
        }
        loadTarget()
    }

    func resumeAfterWake() {
        if !placeholder.isHidden {
            loadTarget()
        }
    }

    func setPanelMode(_ mode: DeskPanelMode) {
        selectedPanelMode = mode
        applyPanelMode()
    }

    func switchToNextPanel() {
        panelModeTask?.cancel()
        if let current = selectedPanelMode, case .locked = current {
            selectedPanelMode = current.afterSteppingNext()
            applyPanelMode()
            return
        }
        guard canSwitchPanel else { return }
        webView.evaluateJavaScript(DeskPanelCommand.next.javaScript, completionHandler: nil)
    }

    func applyPanelCommand(_ command: DeskPanelCommand) {
        switch command {
        case .setMode(let mode):
            setPanelMode(mode)
        case .next:
            switchToNextPanel()
        case .setStageView, .toggleStageView:
            stageViewTask?.cancel()
            stageViewTask = applyWhenBridgeReady(command)
        }
    }

    private func applyPanelMode() {
        panelModeTask?.cancel()
        guard let selectedPanelMode else { return }
        panelModeTask = applyWhenBridgeReady(.setMode(selectedPanelMode))
    }

    private func applyWhenBridgeReady(_ command: DeskPanelCommand) -> Task<Void, Never>? {
        guard canSwitchPanel else { return nil }
        let script = command.javaScript
        return Task { [weak self] in
            // The page can register its bridge after WebKit finishes navigation.
            for _ in 0..<30 {
                guard !Task.isCancelled, let self, self.canSwitchPanel else { return }
                guard let applied = try? await self.webView.evaluateJavaScript(script) as? Bool,
                      !applied else { return }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func loadTarget() {
        panelModeTask?.cancel()
        stageViewTask?.cancel()
        reconnectTask?.cancel()
        reconnectTask = nil
        navigation = nil
        webView.stopLoading()
        let request = URLRequest(
            url: configuration.targetURL,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: 10
        )
        navigation = webView.load(request)
        if navigation == nil {
            showFailure()
        }
    }

    private func showFailure() {
        panelModeTask?.cancel()
        stageViewTask?.cancel()
        navigation = nil
        webView.isHidden = true
        placeholder.stringValue = "暂时无法连接本地 AI Desk\n正在自动重试…"
        placeholder.isHidden = false
        guard reconnectTask == nil else { return }
        let delay = backoff.nextDelay()
        reconnectTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
            self?.loadTarget()
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let frame = action.targetFrame,
              !action.shouldPerformDownload,
              configuration.origin.allowsNavigation(to: action.request.url) else {
            decisionHandler(.cancel)
            if action.targetFrame?.isMainFrame == true, !placeholder.isHidden {
                showFailure()
            }
            return
        }
        if frame.isMainFrame, action.navigationType != .other {
            reconnectTask?.cancel()
            reconnectTask = nil
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor response: WKNavigationResponse,
        decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
    ) {
        guard configuration.origin.allowsNavigation(to: response.response.url),
              let http = response.response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode), response.canShowMIMEType else {
            decisionHandler(.cancel)
            if response.isForMainFrame {
                showFailure()
            }
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        nil
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        panelModeTask?.cancel()
        stageViewTask?.cancel()
        self.navigation = navigation
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let navigation, navigation === self.navigation else { return }
        self.navigation = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        backoff.reset()
        webView.isHidden = false
        placeholder.isHidden = true
        applyPanelMode()
        onPageReady?()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if let navigation, navigation === self.navigation {
            showFailure()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if let navigation, navigation === self.navigation {
            showFailure()
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        showFailure()
    }
}
