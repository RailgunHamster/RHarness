import AppKit
import WebKit

// Save only an HTTP origin. Do not persist navigation paths, tokens or credentials.
func origin(_ url: URL?) -> URL? {
    guard let url = url, let scheme = url.scheme?.lowercased(),
          ["https", "http"].contains(scheme), let host = url.host, !host.isEmpty,
          url.user == nil, url.password == nil else { return nil }
    var parts = URLComponents()
    parts.scheme = scheme
    parts.host = host.lowercased()
    if let port = url.port {
        guard (1...65535).contains(port) else { return nil }
        if port != (scheme == "https" ? 443 : 80) { parts.port = port }
    }
    return parts.url
}

final class Client: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    let team = Bundle.main.bundleIdentifier == "app.cordis.rteam"
    let web = WKWebView(frame: .zero)
    let address = NSTextField()
    let status = NSTextField(labelWithString: "")
    lazy var connectButton = NSButton(title: "连接", target: self, action: #selector(connect))
    var window: NSWindow!
    var node: URL?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let product = team ? "RTeam" : "RHarness"
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = product
        window.delegate = self
        window.minSize = NSSize(width: 630, height: 420)
        window.center()
        window.setFrameAutosaveName(product)
        let menu = NSMenu()
        NSApp.mainMenu = menu
        func submenu(_ name: String) -> NSMenu {
            let item = NSMenuItem()
            menu.addItem(item)
            let m = NSMenu(title: name)
            item.submenu = m
            return m
        }
        submenu(product).addItem(withTitle: "退出 " + product, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = submenu("编辑")
        for (title, action, key) in [("撤销", "undo:", "z"), ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
                                     ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        let navigate = submenu("导航")
        navigate.addItem(withTitle: "返回", action: #selector(back), keyEquivalent: "[").target = self
        navigate.addItem(withTitle: "刷新", action: #selector(reload), keyEquivalent: "r").target = self
        navigate.addItem(withTitle: "节点地址", action: #selector(focus), keyEquivalent: "l").target = self
        address.placeholderString = "https://node.example.org"
        address.target = self
        address.action = #selector(connect)
        address.lineBreakMode = .byTruncatingTail
        address.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.textColor = .secondaryLabelColor
        let bar = NSStackView(views: [
            NSButton(title: "← 返回", target: self, action: #selector(back)),
            NSButton(title: "刷新", target: self, action: #selector(reload)),
            NSButton(title: "节点设置", target: self, action: #selector(toggleSettings)),
            address, connectButton, status,
        ])
        bar.orientation = .horizontal
        guard let view = window.contentView else { return }
        for part in [bar as NSView, web as NSView] {
            part.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(part)
        }
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: view.topAnchor, constant: 8),
            bar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            bar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
            web.topAnchor.constraint(equalTo: bar.bottomAnchor, constant: 8),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        let shared = team ? UserDefaults.standard.persistentDomain(forName: "app.cordis.rharness")?["node"] as? String : nil
        address.stringValue = UserDefaults.standard.string(forKey: "node") ?? shared ?? ""
        if address.stringValue.isEmpty { focus() } else { connect() }
    }

    @objc func focus() {
        address.isHidden = false
        connectButton.isHidden = false
        window.makeFirstResponder(address)
        address.selectText(self)
    }
    @objc func toggleSettings() {
        if address.isHidden || node == nil { focus(); return }
        address.stringValue = node?.absoluteString ?? ""
        address.isHidden = true
        connectButton.isHidden = true
        window.makeFirstResponder(web)
    }
    @objc func reload() { if web.url == nil { connect() } else { web.reload() } }
    @objc func back() {
        web.evaluateJavaScript("window.appBack?.() === true") { [weak self] value, _ in
            if value as? Bool != true, let web = self?.web, web.canGoBack { web.goBack() }
        }
    }
    @objc func connect() {
        let input = address.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: input), let base = origin(url), url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/" else { status.stringValue = "请输入节点源地址"; return }
        node = base
        address.stringValue = base.absoluteString
        address.isHidden = true
        connectButton.isHidden = true
        window.makeFirstResponder(web)
        status.stringValue = "连接中…"
        web.load(URLRequest(url: base.appendingPathComponent(team ? "rteam" : "", isDirectory: true)))
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let frame = action.targetFrame, !frame.isMainFrame { decisionHandler(.allow); return }
        let url = action.request.url
        if action.targetFrame != nil, let node = node, origin(url) == node {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        guard let url = url, let destination = origin(url) else { return }
        if action.targetFrame == nil && destination == node { web.load(action.request) }
        else if action.navigationType == .linkActivated { NSWorkspace.shared.open(url) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let node = node, origin(web.url) == node else { return }
        UserDefaults.standard.set(node.absoluteString, forKey: "node")
        status.stringValue = ""
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { status.stringValue = "无法连接，请检查地址" }
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if node != nil { connect() }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let client = Client()
app.setActivationPolicy(.regular)
app.delegate = client
app.run()
