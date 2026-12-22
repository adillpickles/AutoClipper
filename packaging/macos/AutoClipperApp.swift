// AutoClipper.app's window: one web view that shows launcher.html while AutoClipper starts, then
// AutoClipper itself. Everything else (setup, servers, errors) is in mac_launcher.py, which this
// starts and talks to over pipes, because that part can be tested without a Mac.
//
// Built by scripts/package_macos.py with the Xcode Command Line Tools, for macOS 14 and newer.
// Delegate methods use their async forms: the closure forms changed between Xcode versions.

import AppKit
import WebKit

/// mac_launcher.py, running with the Python inside the app.
@MainActor
final class LauncherProcess {
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var unread = Data()

    var onEvent: (([String: Any]) -> Void)?
    var onExit: (() -> Void)?
    var isRunning: Bool { process.isRunning }

    func start() throws {
        let resources = Bundle.main.resourceURL!
        process.executableURL = resources.appendingPathComponent("python/bin/python3.12")
        // -I ignores the user's own Python settings, -B never writes inside the app.
        // Finder adds a "-psn_..." of its own on some systems, which the launcher doesn't know.
        process.arguments = [
            "-I", "-B", resources.appendingPathComponent("mac_launcher.py").path,
            "--resources", resources.path,
        ] + CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-psn_") }
        process.standardInput = input
        process.standardOutput = output
        process.standardError = Self.errorLog() ?? FileHandle.standardError
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            }
            DispatchQueue.main.async { [weak self] in self?.receive(data) }
        }
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { [weak self] in self?.onExit?() }
        }
        try process.run()
    }

    /// Send one word, such as "retry". See mac_launcher.py for the list.
    func send(_ command: String) {
        try? input.fileHandleForWriting.write(contentsOf: Data((command + "\n").utf8))
    }

    /// Ask it to stop the servers and end. `onExit` says when it has.
    func stop() {
        send("quit")
        try? input.fileHandleForWriting.close()
    }

    func kill() {
        process.terminate()
    }

    private func receive(_ data: Data) {
        unread.append(data)
        while let end = unread.firstIndex(of: UInt8(ascii: "\n")) {
            let line = Data(unread[unread.startIndex..<end])
            unread = Data(unread[unread.index(after: end)...])
            if let event = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] {
                onEvent?(event)
            }
        }
    }

    /// Where Python's own errors go, for the case that mac_launcher.py can't even start.
    private static func errorLog() -> FileHandle? {
        let folder = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/AutoClipper")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent("launcher-errors.log")
        FileManager.default.createFile(atPath: file.path, contents: nil)
        return try? FileHandle(forWritingTo: file)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let launcher = LauncherProcess()
    private var window: NSWindow!
    private var webView: WKWebView!
    /// The web app's and the API's addresses, once the servers run.
    private var origins: [String] = []
    /// The launcher.html event to show, kept until that page has loaded.
    private var pageEvent: [String: Any]?
    private var showsLauncherPage = false
    private var launcherPageLoaded = false
    private var isQuitting = false
    private var savedFiles: [ObjectIdentifier: URL] = [:]
    private var activity: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let other = otherInstance() {
            other.activate()
            NSApp.terminate(nil)
            return
        }
        // Without this, macOS slows AutoClipper down while its window is hidden.
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep, reason: "Finding clips")
        NSApp.mainMenu = makeMenu()
        makeWindow()

        launcher.onEvent = { [weak self] event in self?.handle(event) }
        launcher.onExit = { [weak self] in self?.launcherExited() }
        do {
            try launcher.start()
        } catch {
            showFatalError(error.localizedDescription)
        }
    }

    /// Another copy of AutoClipper, such as one opened from the disk image.
    private func otherInstance() -> NSRunningApplication? {
        guard let identifier = Bundle.main.bundleIdentifier else { return nil }
        return NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
            .first { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
    }

    // MARK: Events from the launcher

    private func handle(_ event: [String: Any]) {
        if event["event"] as? String == "ready" {
            guard let page = event["page"] as? String else { return }
            origins = event["origins"] as? [String] ?? []
            showsLauncherPage = false
            // No address of its own: the page signs in by sending the backend a one-time ticket.
            webView.loadHTMLString(page, baseURL: nil)
            return
        }
        pageEvent = event
        if !showsLauncherPage {
            loadLauncherPage()
        } else if launcherPageLoaded {
            showPageEvent()
        }
    }

    private func loadLauncherPage() {
        showsLauncherPage = true
        launcherPageLoaded = false
        let file = Bundle.main.resourceURL!.appendingPathComponent("launcher.html")
        let page = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        webView.loadHTMLString(page, baseURL: nil)
    }

    private func showPageEvent() {
        guard let pageEvent,
            let json = try? JSONSerialization.data(withJSONObject: pageEvent),
            let text = String(data: json, encoding: .utf8)
        else { return }
        webView.evaluateJavaScript("show(\(text))", completionHandler: nil)
    }

    private func launcherExited() {
        if isQuitting {
            NSApp.reply(toApplicationShouldTerminate: true)
        } else {
            showFatalError(
                "Open it again. If it fails again, send us the files in Library/Logs/AutoClipper.")
        }
    }

    private func showFatalError(_ text: String) {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "AutoClipper stopped unexpectedly"
        alert.informativeText = text
        alert.runModal()
        NSApp.terminate(nil)
    }

    // MARK: Quitting

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard launcher.isRunning else { return .terminateNow }
        if !isQuitting {
            isQuitting = true
            window.orderOut(nil)
            launcher.stop()
            // The servers get 5 seconds to stop. This is for a launcher that is stuck.
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [launcher] in launcher.kill() }
        }
        return .terminateLater
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication, hasVisibleWindows flag: Bool
    ) -> Bool {
        window?.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }

    // MARK: Window and menu

    private func makeWindow() {
        let configuration = WKWebViewConfiguration()
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.preferences.isElementFullscreenEnabled = true
        // Tab stops at buttons and links too, not only at text boxes.
        configuration.preferences.tabFocusesLinks = true
        configuration.userContentController.add(self, name: "launcher")

        let canvas = NSColor(srgbRed: 14 / 255, green: 14 / 255, blue: 16 / 255, alpha: 1)
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.underPageBackgroundColor = canvas
        webView.allowsMagnification = true
        // For Safari's Develop menu, when started from Terminal with this set.
        webView.isInspectable =
            ProcessInfo.processInfo.environment["AUTOCLIPPER_WINDOW"] == "devtools"

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false)
        window.isReleasedWhenClosed = false
        window.title = "AutoClipper"
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = canvas
        window.titlebarAppearsTransparent = true
        window.tabbingMode = .disallowed
        window.contentMinSize = NSSize(width: 480, height: 480)
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("AutoClipper")

        loadLauncherPage()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func makeMenu() -> NSMenu {
        let bar = NSMenu()
        func addMenu(_ title: String, _ items: [NSMenuItem]) {
            let menu = NSMenu(title: title)
            for item in items {
                menu.addItem(item)
            }
            let holder = NSMenuItem()
            holder.submenu = menu
            bar.addItem(holder)
        }
        func item(_ title: String, _ action: Selector, _ key: String = "") -> NSMenuItem {
            NSMenuItem(title: title, action: action, keyEquivalent: key)
        }

        let hideOthers = item(
            "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        let fullScreen = item(
            "Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]

        addMenu("AutoClipper", [
            item(
                "About AutoClipper",
                #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            .separator(),
            item("Repair AutoClipper...", #selector(repair(_:))),
            item("Open Logs", #selector(openLogs(_:))),
            .separator(),
            item("Hide AutoClipper", #selector(NSApplication.hide(_:)), "h"),
            hideOthers,
            item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item("Quit AutoClipper", #selector(NSApplication.terminate(_:)), "q"),
        ])
        // Without these, Command-C and Command-V do nothing in text boxes.
        addMenu("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "Z"),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        addMenu("View", [
            item("Reload", #selector(reloadPage(_:)), "r"),
            fullScreen,
        ])
        addMenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        return bar
    }

    // Not named reload(_:), which the web view has too and would answer first.
    @objc private func reloadPage(_ sender: Any?) {
        // launcher.html and the sign-in page have no address to load again.
        if isAppPage(webView.url) {
            webView.reload()
        }
    }

    @objc private func openLogs(_ sender: Any?) {
        launcher.send("logs")
    }

    @objc private func repair(_ sender: Any?) {
        let alert = NSAlert()
        alert.messageText = "Repair AutoClipper?"
        alert.informativeText =
            "This installs AutoClipper's components again, which takes a few minutes and stops "
            + "anything it's working on. Your clips and settings stay."
        alert.addButton(withTitle: "Repair")
        alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn {
            launcher.send("repair")
        }
    }

    // MARK: Addresses

    private func isAppPage(_ url: URL?) -> Bool {
        guard let url, url.scheme == "http", let host = url.host, let port = url.port else {
            return false
        }
        return origins.contains("http://\(host):\(port)")
    }

    private func openInBrowser(_ url: URL) {
        if ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
    }
}

// MARK: Buttons in launcher.html

extension AppDelegate: WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        if showsLauncherPage, message.frameInfo.isMainFrame, let command = message.body as? String {
            launcher.send(command)
        }
    }
}

// MARK: Pages and links

extension AppDelegate: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .cancel }
        if navigationAction.shouldPerformDownload {
            return .download
        }
        // The Twitch and YouTube players are pages inside the page. New windows, which have no
        // frame yet, go to createWebViewWith below.
        guard let frame = navigationAction.targetFrame, frame.isMainFrame else { return .allow }
        if isAppPage(url) || url.absoluteString == "about:blank" {
            return .allow
        }
        if navigationAction.navigationType == .linkActivated {
            openInBrowser(url)
        }
        return .cancel
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse
    ) async -> WKNavigationResponsePolicy {
        let response = navigationResponse.response as? HTTPURLResponse
        let disposition = response?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        if disposition.lowercased().hasPrefix("attachment") || !navigationResponse.canShowMIMEType {
            return .download
        }
        // An error answer to a download link. Stay on the page instead of showing it.
        if navigationResponse.isForMainFrame, let url = response?.url,
            url.absoluteString.hasPrefix("\(origins.last ?? "none")/api/")
        {
            return .cancel
        }
        return .allow
    }

    func webView(
        _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    func webView(
        _ webView: WKWebView, navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if showsLauncherPage {
            launcherPageLoaded = true
            showPageEvent()
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if showsLauncherPage {
            loadLauncherPage()
        } else {
            webView.reload()
        }
    }
}

// MARK: Dialogs, file pickers and new windows

extension AppDelegate: WKUIDelegate {
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isAppPage(url) {
                webView.load(navigationAction.request)
            } else {
                openInBrowser(url)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo
    ) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        let answer = await panel.beginSheetModal(for: window)
        return answer == .OK ? panel.urls : nil
    }

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async {
        let alert = NSAlert()
        alert.messageText = message
        _ = await alert.beginSheetModal(for: window)
    }

    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return await alert.beginSheetModal(for: window) == .alertFirstButtonReturn
    }
}

// MARK: Saving clips

extension AppDelegate: WKDownloadDelegate {
    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse,
        suggestedFilename: String
    ) async -> URL? {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let name = suggestedFilename.replacingOccurrences(of: "/", with: "-") as NSString
        // WebKit wants a name that isn't taken: "clip.mp4", then "clip 2.mp4".
        var file = folder.appendingPathComponent(name as String)
        var number = 2
        while FileManager.default.fileExists(atPath: file.path) {
            let numbered = "\(name.deletingPathExtension) \(number)"
            file = folder.appendingPathComponent(
                name.pathExtension.isEmpty ? numbered : "\(numbered).\(name.pathExtension)")
            number += 1
        }
        savedFiles[ObjectIdentifier(download)] = file
        showStatus("Saving \(file.lastPathComponent) to Downloads...")
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = savedFiles.removeValue(forKey: ObjectIdentifier(download)) else { return }
        showStatus("Saved \(file.lastPathComponent) to Downloads")
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let file = savedFiles.removeValue(forKey: ObjectIdentifier(download))
        showStatus("")
        let alert = NSAlert()
        alert.messageText = "Couldn't save \(file?.lastPathComponent ?? "the file")"
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    /// Show `text` under the window's title for a few seconds.
    private func showStatus(_ text: String) {
        window.subtitle = text
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self, self.window.subtitle == text else { return }
            self.window.subtitle = ""
        }
    }
}

@main
enum AutoClipperApp {
    // NSApplication keeps only a weak reference to its delegate.
    @MainActor private static let delegate = AppDelegate()

    @MainActor static func main() {
        // A launcher that has just ended would otherwise end the window too, when written to.
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        app.run()
    }
}
