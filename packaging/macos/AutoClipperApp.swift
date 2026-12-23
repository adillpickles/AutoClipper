// AutoClipper.app: one window with one web view, which shows setup.html while the first launch
// downloads, then AutoClipper itself. Everything else (setup, servers, errors) is in
// mac_launcher.py, which this starts and talks to over pipes, because that part can be tested
// without a Mac. This file has the start, the menus and the end; AppWindow.swift has the window
// and WebPage.swift what a page may ask for.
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
    let launcher = LauncherProcess()
    var window: NSWindow!
    var webView: PageView!
    var notice: NoticeView!
    /// The web app's and the API's addresses, once the servers run.
    var origins: [String] = []
    /// The event the setup page shows, kept until that page has loaded, or for a new one.
    var setupEvent: [String: Any]?
    var showsSetupPage = false
    var setupPageLoaded = false
    var recovery = PageRecovery()
    /// The cookie that signs the window in, in memory only. See `recover`.
    var session: HTTPCookie?
    var sessionTimer: Timer?
    /// Downloads on their way, and the files the page has said were saved.
    var savingFiles: [WKDownload: SavingFile] = [:]
    var savedFiles: [URL] = []
    var isQuitting = false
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
        switch event["event"] as? String {
        case "open":
            guard let page = event["page"] as? String else { return }
            origins = event["origins"] as? [String] ?? []
            openApp(signInPage: page, intro: event["intro"] as? String)
        case "copied":
            // Not kept: a page that has to start again shows its error instead.
            show(event)
        default:
            setupEvent = event
            if !showsSetupPage {
                loadSetupPage()
            } else if setupPageLoaded {
                show(event)
            }
        }
    }

    /// Have the setup page show an event. packaging/setup.html lists them.
    func show(_ event: [String: Any]) {
        guard showsSetupPage, let json = try? JSONSerialization.data(withJSONObject: event),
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
            Task {
                await finishDownloads()
                launcher.stop()
                // The servers get 5 seconds to stop. This is for a launcher that is stuck.
                try? await Task.sleep(for: .seconds(15))
                launcher.kill()
            }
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

    // MARK: Menus

    private func makeMenu() -> NSMenu {
        let bar = NSMenu()
        @discardableResult
        func addMenu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
            let menu = NSMenu(title: title)
            for item in items {
                menu.addItem(item)
            }
            let holder = NSMenuItem()
            holder.submenu = menu
            bar.addItem(holder)
            return menu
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
            item("Settings...", #selector(openSettings(_:)), ","),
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
        NSApp.windowsMenu = addMenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        NSApp.helpMenu = addMenu("Help", [
            item("How AutoClipper Works", #selector(openHelp(_:)), "?"),
            item("Report a Problem...", #selector(reportProblem(_:))),
        ])
        return bar
    }

    // Not named reload(_:), which the web view has too and would answer first.
    @objc private func reloadPage(_ sender: Any?) {
        webView.reload()
    }

    @objc private func openSettings(_ sender: Any?) {
        tellPage(["type": "open", "path": "/settings"])
    }

    @objc private func openHelp(_ sender: Any?) {
        tellPage(["type": "open", "path": "/how-it-works"])
    }

    @objc private func reportProblem(_ sender: Any?) {
        NSWorkspace.shared.open(URL(string: "https://github.com/adillpickles/AutoClipper/issues")!)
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
}

extension AppDelegate: NSMenuItemValidation {
    /// These need the app's page: the setup and sign-in pages have no address to load again.
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(reloadPage(_:)), #selector(openSettings(_:)), #selector(openHelp(_:)):
            return !showsSetupPage && isAppPage(webView.url)
        default:
            return true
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
