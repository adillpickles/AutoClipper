// The window: the page fills it under a transparent title bar, and macOS draws its three buttons in
// the corner the pages keep free. What a page has to know and do for that is in
// docs/development/windows-download.md ("A window on another system").

import AppKit
import WebKit

/// The dark background every page starts from (--surface-canvas in the web app).
private let canvas = NSColor(srgbRed: 14 / 255, green: 14 / 255, blue: 16 / 255, alpha: 1)

/// The web view, which also does the title bar's work: the page says whether a press moves the
/// window, because WebKit doesn't know `app-region`.
@MainActor
final class PageView: WKWebView {
    /// Marks the page and passes on every press: the nearest of these elements decides.
    static let script = """
        document.documentElement.dataset.window = "mac";
        addEventListener("mousedown", (event) => {
          if (event.button !== 0) return;
          const moves = event.target.closest?.(
            'a, button, input, select, textarea, summary, [tabindex], [role="dialog"], '
              + '[data-floating-panel], .page-scrollbar, .window-no-drag, .window-drag',
          )?.matches(".window-drag");
          webkit.messageHandlers.window.postMessage(moves ? "drag" : "press");
          if (moves) event.preventDefault();
        }, true);
        """
    /// The pages' top row (--window-top).
    private static let topRow: CGFloat = 32
    /// A page that takes longer than this to answer has crashed or hangs.
    private static let answerTime = 0.3

    /// A press the page hasn't answered for yet.
    private var press: NSEvent?

    override func mouseDown(with event: NSEvent) {
        press = event
        if isInTopRow(event) {
            // The top row moves the window even when there is no page to ask.
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.answerTime) { [weak self] in
                guard let self, self.press === event else { return }
                self.answer(moves: true)
            }
        }
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        press = nil
        super.mouseUp(with: event)
    }

    /// As with a title bar, the first press on another app's side moves the window right away.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        event.map(isInTopRow) == true || super.acceptsFirstMouse(for: event)
    }

    /// What the page said about the last press.
    func answer(moves: Bool) {
        if moves, let press {
            window?.titleBarPress(press)
        }
        press = nil
    }

    private func isInTopRow(_ event: NSEvent) -> Bool {
        guard let content = window?.contentView else { return false }
        return content.bounds.height - event.locationInWindow.y < Self.topRow
    }
}

extension NSWindow {
    /// Move the window, or do what a double-click on a title bar is set to in System Settings.
    func titleBarPress(_ event: NSEvent) {
        guard !styleMask.contains(.fullScreen) else { return }
        if event.clickCount == 2 {
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "None": break
            case "Minimize": performMiniaturize(nil)
            default: performZoom(nil)
            }
        } else if NSEvent.pressedMouseButtons & 1 == 1 {
            performDrag(with: event)
        }
    }
}

/// Covers an empty or broken page, with a line of text when there's something to say. It can be
/// dragged anywhere, like a title bar.
@MainActor
final class NoticeView: NSView {
    private let label = NSTextField(labelWithString: "")

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = canvas.cgColor
        label.font = .systemFont(ofSize: 13)
        label.textColor = NSColor(srgbRed: 161 / 255, green: 161 / 255, blue: 170 / 255, alpha: 1)
        label.alignment = .center
        label.maximumNumberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: centerXAnchor),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
            label.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor, constant: -48),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("not used")
    }

    func show(_ text: String) {
        label.stringValue = text
        isHidden = false
        NSAccessibility.post(
            element: NSApp.mainWindow ?? self, notification: .announcementRequested,
            userInfo: [.announcement: text])
    }

    override func mouseDown(with event: NSEvent) {
        window?.titleBarPress(event)
    }
}

/// Decides how a page comes back after WebKit lost one of its processes, as `PageRecovery` does in
/// the Windows window: several that end together count once, and it stops when it keeps happening.
struct PageRecovery {
    enum Step {
        case nothing, reload, giveUp
    }

    static let wait = 0.3
    private static let limit = 3
    private static let within = 60.0

    private var reloads: [Date] = []
    private var isWaiting = false
    private var pageGone = false

    /// Something ended. True for the first of a burst: call `next` after `wait`.
    mutating func add(pageGone: Bool) -> Bool {
        self.pageGone = self.pageGone || pageGone
        defer { isWaiting = true }
        return !isWaiting
    }

    mutating func next(signedOut: Bool, now: Date = Date()) -> Step {
        isWaiting = false
        guard pageGone || signedOut else { return .nothing }
        reloads.removeAll { now.timeIntervalSince($0) > Self.within }
        guard reloads.count < Self.limit else { return .giveUp }
        reloads.append(now)
        pageGone = false
        return .reload
    }
}

extension AppDelegate {
    /// How long the window may stay empty before it says why.
    private static let quietOpening = 3.0
    /// How long a loaded page gets to draw itself behind the cover.
    private static let firstPicture = 0.1
    /// How often to look whether the window is still signed in.
    private static let sessionCheck = 5.0

    func makeWindow() {
        let configuration = WKWebViewConfiguration()
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.preferences.isElementFullscreenEnabled = true
        // Tab stops at buttons and links too, not only at text boxes.
        configuration.preferences.tabFocusesLinks = true
        let controller = configuration.userContentController
        controller.addUserScript(Self.pageScript(PageView.script))
        controller.add(self, name: "launcher")
        controller.add(self, name: "window")
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "chooseFolder")

        webView = PageView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.underPageBackgroundColor = canvas
        webView.allowsMagnification = true
        // For Safari's Develop menu, when started from Terminal with this set.
        webView.isInspectable =
            ProcessInfo.processInfo.environment["AUTOCLIPPER_WINDOW"] == "devtools"
        notice = NoticeView()

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false)
        window.isReleasedWhenClosed = false
        // For the Window menu, Mission Control and screen readers; the page has the name itself.
        window.title = "AutoClipper"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = canvas
        window.tabbingMode = .disallowed
        window.contentMinSize = NSSize(width: 480, height: 480)
        let content = NSView()
        for view in [webView, notice] as [NSView] {
            view.frame = content.bounds
            view.autoresizingMask = [.width, .height]
            content.addSubview(view)
        }
        window.contentView = content
        window.center()
        window.setFrameAutosaveName("AutoClipper")
        window.makeFirstResponder(webView)

        sayOpeningIfSlow()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private static func pageScript(_ source: String) -> WKUserScript {
        WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    // MARK: Pages

    func loadSetupPage() {
        showsSetupPage = true
        setupPageLoaded = false
        let file = Bundle.main.resourceURL!.appendingPathComponent("setup.html")
        let page = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        webView.loadHTMLString(page, baseURL: nil)
    }

    /// Sign in and open the app. `intro` says how the setup page's welcome ended, for an app that
    /// hasn't shown yet and would greet again (web/src/lib/onboarding.ts).
    func openApp(signInPage: String, intro: String?) {
        showsSetupPage = false
        session = nil
        if let intro {
            webView.configuration.userContentController.addUserScript(
                Self.pageScript(
                    """
                    if (location.protocol === "http:") {
                      try { localStorage.setItem("autoclipper.first-run", "\(intro)"); } catch {}
                    }
                    """))
        }
        sayOpeningIfSlow()
        // No address of its own: the page signs in by sending the backend a one-time ticket.
        webView.loadHTMLString(signInPage, baseURL: nil)
    }

    /// The app's page has loaded.
    func appOpened() {
        launcher.send("opened")
        let controller = webView.configuration.userContentController
        if controller.userScripts.count > 1 {
            // The app has read how the welcome ended, and keeps that itself now.
            controller.removeAllUserScripts()
            controller.addUserScript(Self.pageScript(PageView.script))
        }
        Task {
            session = await sessionCookie() ?? session
            checkSession()
        }
    }

    private func sayOpeningIfSlow() {
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.quietOpening) { [weak self] in
            guard let self, !self.showsSetupPage, !self.isAppPage(self.webView.url) else { return }
            self.notice.show("Opening AutoClipper...")
        }
    }

    /// Show the page that has just loaded. Until its first picture the web view is light gray.
    func uncover() {
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstPicture) { [weak self] in
            self?.notice.isHidden = true
        }
    }

    /// Tell the app's page something: web/src/lib/app-window.ts has the list.
    func tellPage(_ message: [String: Any]) {
        guard !showsSetupPage, isAppPage(webView.url) else { return }
        webView.callAsyncJavaScript(
            "dispatchEvent(new CustomEvent('autoclipper:window', { detail: message }))",
            arguments: ["message": message], in: nil, in: .page)
    }

    func isAppPage(_ url: URL?) -> Bool {
        guard let url, url.scheme == "http", let host = url.host, let port = url.port else {
            return false
        }
        return origins.contains("http://\(host):\(port)")
    }

    // MARK: When WebKit loses a process

    /// WebKit keeps the session cookie in its network process and says nothing when that ends,
    /// such as when the Mac runs out of memory. The page stays, but nothing it asks for works.
    private func checkSession() {
        guard sessionTimer == nil else { return }
        sessionTimer = Timer.scheduledTimer(withTimeInterval: Self.sessionCheck, repeats: true) {
            [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.session != nil, await self.sessionCookie() == nil else {
                    return
                }
                self.recover(pageGone: false)
            }
        }
    }

    /// Bring the page back, and put the session cookie back if it's gone too.
    func recover(pageGone: Bool) {
        guard recovery.add(pageGone: pageGone) else { return }
        Task {
            try? await Task.sleep(for: .seconds(PageRecovery.wait))
            let found = await sessionCookie()
            let signedOut = !showsSetupPage && session != nil && found == nil
            switch recovery.next(signedOut: signedOut) {
            case .nothing:
                break
            case .giveUp:
                sessionTimer?.invalidate()
                sessionTimer = nil
                notice.show("This page keeps closing.\nClose the window and open AutoClipper again.")
            case .reload:
                if signedOut, let session {
                    await webView.configuration.websiteDataStore.httpCookieStore.setCookie(session)
                }
                if showsSetupPage {
                    loadSetupPage()
                } else if isAppPage(webView.url) {
                    webView.reload()
                } else if let origin = origins.first, let url = URL(string: origin) {
                    webView.load(URLRequest(url: url))
                }
            }
        }
    }

    private func sessionCookie() async -> HTTPCookie? {
        await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
            .first { $0.name == "autoclipper_desktop_session" && $0.domain == "127.0.0.1" }
    }
}
