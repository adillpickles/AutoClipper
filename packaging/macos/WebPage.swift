// What the page may ask the window for: its messages, links, dialogs, file pickers and downloads.

import AppKit
import WebKit

// MARK: Messages from the page

extension AppDelegate: WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        guard message.frameInfo.isMainFrame else { return }
        switch (message.name, message.body) {
        case ("window", let word as String):
            webView.answer(moves: word == "drag")
        case ("window", let request as [String: Any]):
            if let index = request["reveal"] as? Int, savedFiles.indices.contains(index) {
                NSWorkspace.shared.activateFileViewerSelecting([savedFiles[index]])
            }
        case ("launcher", let word as String) where showsSetupPage:
            if word == "close" {
                window.performClose(nil)
            } else {
                launcher.send(word)
            }
        default:
            break
        }
    }
}

extension AppDelegate: WKScriptMessageHandlerWithReply {
    /// "chooseFolder": the folder someone picks, or nil. The message is the one to start from.
    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, isAppPage(webView.url) else { return (nil, nil) }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.prompt = "Choose"
        panel.message = "AutoClipper copies every finished clip and highlights video here."
        if let path = message.body as? String, !path.isEmpty {
            panel.directoryURL = URL(
                fileURLWithPath: (path as NSString).expandingTildeInPath, isDirectory: true)
        } else {
            panel.directoryURL =
                FileManager.default.urls(for: .moviesDirectory, in: .userDomainMask).first
        }
        let answer = await panel.beginSheetModal(for: window)
        return (answer == .OK ? panel.url?.path : nil, nil)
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

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if showsSetupPage || isAppPage(webView.url) {
            notice.isHidden = true
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if showsSetupPage {
            setupPageLoaded = true
            if let setupEvent {
                show(setupEvent)
            }
        } else if isAppPage(webView.url) {
            appOpened()
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        recover(pageGone: true)
    }

    private func openInBrowser(_ url: URL) {
        if ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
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
        let name = suggestedFilename.replacingOccurrences(of: "/", with: "-")
        let taken = Array(savingFiles.values)
        // The first time, macOS asks whether AutoClipper may use Downloads and holds up whoever
        // opened the folder until someone answers. On the main thread that would be the window.
        var file = await Task.detached { Self.freeFile(named: name, in: folder, except: taken) }.value
        if file == nil {
            file = await askWhereToSave(name)
        }
        savingFiles[ObjectIdentifier(download)] = file
        return file
    }

    /// WebKit wants a name that isn't taken: "clip.mp4", then "clip 2.mp4". Nil when macOS doesn't
    /// let AutoClipper into the folder.
    nonisolated private static func freeFile(
        named name: String, in folder: URL, except taken: [URL]
    ) -> URL? {
        guard let there = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else {
            return nil
        }
        // Most Macs' disks take "Clip.mp4" and "clip.mp4" for the same file.
        let used = Set((there + taken.map(\.lastPathComponent)).map { $0.lowercased() })
        let stem = (name as NSString).deletingPathExtension
        let type = (name as NSString).pathExtension
        var free = name
        var number = 2
        while used.contains(free.lowercased()) {
            free = "\(stem) \(number)" + (type.isEmpty ? "" : ".\(type)")
            number += 1
        }
        return folder.appendingPathComponent(free)
    }

    private func askWhereToSave(_ name: String) async -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.message = "macOS doesn't let AutoClipper use your Downloads folder. Choose another one."
        guard await panel.beginSheetModal(for: window) == .OK, let file = panel.url else {
            return nil
        }
        // The panel asked whether to replace it, and WebKit wouldn't.
        try? FileManager.default.removeItem(at: file)
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = savingFiles.removeValue(forKey: ObjectIdentifier(download)) else { return }
        savedFiles.append(file)
        tellPage([
            "type": "saved",
            "name": file.lastPathComponent,
            "folder": FileManager.default.displayName(
                atPath: file.deletingLastPathComponent().path),
            "id": savedFiles.count - 1,
        ])
        // The Downloads folder in the Dock bounces, as it does for other apps.
        DistributedNotificationCenter.default().post(
            name: Notification.Name("com.apple.DownloadFileFinished"), object: file.path)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        // Without a file, someone chose Cancel.
        guard let file = savingFiles.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let alert = NSAlert()
        alert.messageText = "Couldn't save \(file.lastPathComponent)"
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: window, completionHandler: nil)
    }
}
