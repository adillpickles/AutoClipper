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
        // An error answer to a download link, the only thing that opens these addresses. Stay on
        // the page instead of showing it.
        if navigationResponse.isForMainFrame, let url = response?.url,
            url.absoluteString.hasPrefix("\(origins.last ?? "none")/api/")
        {
            makeAlert("Couldn't download this", "Reload the page and try again.")
                .beginSheetModal(for: window, completionHandler: nil)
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
            uncover()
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

/// A download on its way. WebKit writes it in a folder of its own, so that only a whole file ever
/// gets to its place.
struct SavingFile {
    /// Where it goes. The name gets a number if it's taken by then: "clip 2.mp4".
    var place: URL
    /// The person chose to replace the file that's there.
    var replaces = false
    /// Where WebKit writes it, once that's known.
    var part: URL?
    /// Why it couldn't be saved, kept while AutoClipper quits. See `finishDownloads`.
    var problem: String?

    func moveToPlace() throws -> URL {
        guard let part else { throw CocoaError(.fileNoSuchFile) }
        defer { removePart() }
        let files = FileManager.default
        if replaces, files.fileExists(atPath: place.path) {
            return try files.replaceItemAt(
                place, withItemAt: part, options: .usingNewMetadataOnly) ?? place
        }
        let stem = place.deletingPathExtension().lastPathComponent
        let type = place.pathExtension
        var file = place
        var number = 2
        while true {
            do {
                try files.moveItem(at: part, to: file)
                return file
            } catch CocoaError.fileWriteFileExists {
                file = place.deletingLastPathComponent().appendingPathComponent(
                    "\(stem) \(number)" + (type.isEmpty ? "" : ".\(type)"))
                number += 1
            }
        }
    }

    func removePart() {
        guard let part else { return }
        try? FileManager.default.removeItem(at: part.deletingLastPathComponent())
    }
}

extension AppDelegate: WKDownloadDelegate {
    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse,
        suggestedFilename: String
    ) async -> URL? {
        let name = suggestedFilename.replacingOccurrences(of: "/", with: "-")
        let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        var place = downloads.appendingPathComponent(name)
        savingFiles[download] = SavingFile(place: place)
        // The first time, macOS asks whether AutoClipper may use Downloads and holds up whoever
        // opened the folder until someone answers. On the main thread that would be the window.
        let allowed = await Task.detached {
            (try? FileManager.default.contentsOfDirectory(atPath: downloads.path)) != nil
        }.value
        if !allowed {
            guard let chosen = await askWhereToSave(name) else {
                savingFiles[download] = nil
                return nil
            }
            place = chosen
            savingFiles[download]?.place = chosen
            // The panel has asked about that.
            savingFiles[download]?.replaces = FileManager.default.fileExists(atPath: chosen.path)
        }
        do {
            // On the same disk, so that moving it is instant.
            let folder = try FileManager.default.url(
                for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: place,
                create: true)
            let part = folder.appendingPathComponent(name)
            savingFiles[download]?.part = part
            return part
        } catch {
            couldntSave(download, error)
            return nil
        }
    }

    private func askWhereToSave(_ name: String) async -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.message = "macOS doesn't let AutoClipper use your Downloads folder. Choose another one."
        return await panel.beginSheetModal(for: window) == .OK ? panel.url : nil
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = savingFiles[download] else { return }
        Task {
            do {
                let saved = try await Task.detached { try file.moveToPlace() }.value
                savingFiles[download] = nil
                sayWhereItIs(saved)
            } catch {
                couldntSave(download, error)
            }
        }
    }

    private func sayWhereItIs(_ file: URL) {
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
        couldntSave(download, error)
    }

    private func couldntSave(_ download: WKDownload, _ error: Error) {
        // Not there anymore when someone chose Cancel.
        guard let file = savingFiles[download] else { return }
        file.removePart()
        if isQuitting {
            savingFiles[download]?.problem = error.localizedDescription
        } else {
            savingFiles[download] = nil
            makeAlert("Couldn't save \(file.place.lastPathComponent)", error.localizedDescription)
                .beginSheetModal(for: window, completionHandler: nil)
        }
    }

    /// The servers send the downloads, so quitting waits for them, but not for one that has
    /// stopped.
    func finishDownloads() async {
        var arrived: Int64 = -1
        var quietSeconds = 0
        while savingFiles.values.contains(where: { $0.problem == nil }), quietSeconds < 10 {
            let now = savingFiles.keys.reduce(0) { $0 + $1.progress.completedUnitCount }
            quietSeconds = now == arrived ? quietSeconds + 1 : 0
            arrived = now
            try? await Task.sleep(for: .seconds(1))
        }
        for file in savingFiles.values {
            file.removePart()
            // Not a sheet: the window is hidden.
            makeAlert(
                "Couldn't save \(file.place.lastPathComponent)",
                file.problem ?? "The download stopped."
            ).runModal()
        }
    }

    private func makeAlert(_ title: String, _ text: String) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        return alert
    }
}
