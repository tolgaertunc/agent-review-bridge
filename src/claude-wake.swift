// Start the first Desktop turn. A warmed session queues asyncRewake feedback
// without running it. Never put review data, paths or peer text in the UI.
import Cocoa

var restore: NSRunningApplication?
func restoreFocus() {
    if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.anthropic.claudefordesktop" {
        restore?.activate()
    }
}

func refuse(_ reason: String) -> Never {
    restoreFocus()
    FileHandle.standardError.write(Data(reason.utf8))
    exit(1)
}

func value(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    AXUIElementCopyAttributeValue(element, key as CFString, &result)
    return result
}

func element(_ parent: AXUIElement, _ key: String) -> AXUIElement? {
    guard let item = value(parent, key), CFGetTypeID(item) == AXUIElementGetTypeID() else { return nil }
    return (item as! AXUIElement)
}

func text(_ item: AXUIElement, _ key: String) -> String {
    value(item, key) as? String ?? ""
}

func label(_ item: AXUIElement) -> String {
    let title = text(item, "AXTitle")
    return title.isEmpty ? text(item, "AXDescription") : title
}

func readChildren(_ node: AXUIElement) -> (children: [AXUIElement], unreadable: Bool) {
    var result: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(node, "AXChildren" as CFString, &result)
    if err == .attributeUnsupported || err == .noValue { return ([], false) }
    guard err == .success else { return ([], true) }
    if result == nil { return ([], false) }
    guard let list = result as? [AXUIElement] else { return ([], true) }
    return (list, false)
}

func boundedFind<T>(_ parent: T, maxDepth: Int = 40, maxNodes: Int = 4000, children: (T) -> (children: [T], unreadable: Bool), matches: (T) -> Bool) -> (elements: [T], truncated: Bool) {
    var visited = 0
    var truncated = false
    var found: [T] = []
    func walk(_ node: T, _ depth: Int) {
        if depth > maxDepth || visited >= maxNodes {
            truncated = true
            return
        }
        visited += 1
        if matches(node) {
            found.append(node)
            return
        }
        let next = children(node)
        if next.unreadable {
            truncated = true
            return
        }
        for child in next.children {
            if visited >= maxNodes {
                truncated = true
                break
            }
            walk(child, depth + 1)
        }
    }
    walk(parent, 0)
    return (found, truncated)
}

func find(_ parent: AXUIElement, _ role: String, _ name: String? = nil, maxDepth: Int = 40, maxNodes: Int = 4000) -> (elements: [AXUIElement], truncated: Bool) {
    boundedFind(
        parent,
        maxDepth: maxDepth,
        maxNodes: maxNodes,
        children: readChildren,
        matches: { text($0, "AXRole") == role && (name == nil || label($0) == name) }
    )
}

if CommandLine.arguments.dropFirst().elementsEqual(["--self-test"]) {
    final class Node {
        let match: Bool
        let children: [Node]
        let unreadable: Bool
        init(_ match: Bool, _ children: [Node] = [], unreadable: Bool = false) {
            self.match = match
            self.children = children
            self.unreadable = unreadable
        }
    }
    func unique(_ r: (elements: [Node], truncated: Bool)) -> Bool {
        !r.truncated && r.elements.count == 1
    }
    // 1. Single match within limits passes.
    let okTree = Node(false, [Node(true), Node(false, [Node(false)])])
    let rOk = boundedFind(okTree, maxDepth: 4, maxNodes: 10, children: { ($0.children, $0.unreadable) }, matches: { $0.match })
    guard unique(rOk) else { FileHandle.standardError.write(Data("okTree failed".utf8)); exit(1) }
    // 2. Second match beyond maxDepth is flagged truncated and fails uniqueness.
    var deepChain = Node(true)
    for _ in 0..<5 { deepChain = Node(false, [deepChain]) }
    let depthTree = Node(false, [Node(true), deepChain])
    let rDepth = boundedFind(depthTree, maxDepth: 3, maxNodes: 100, children: { ($0.children, $0.unreadable) }, matches: { $0.match })
    guard rDepth.truncated && rDepth.elements.count == 1 && !unique(rDepth) else {
        FileHandle.standardError.write(Data("depthTree failed".utf8)); exit(1)
    }
    // 3. Second match beyond maxNodes is flagged truncated and fails uniqueness.
    let wideTree = Node(false, [Node(true), Node(false), Node(false), Node(false), Node(true)])
    let rNodes = boundedFind(wideTree, maxDepth: 10, maxNodes: 3, children: { ($0.children, $0.unreadable) }, matches: { $0.match })
    guard rNodes.truncated && rNodes.elements.count == 1 && !unique(rNodes) else {
        FileHandle.standardError.write(Data("nodesTree failed".utf8)); exit(1)
    }
    // 4. Unreadable subtree is flagged truncated and fails uniqueness.
    let unreadableTree = Node(false, [Node(true), Node(false, [], unreadable: true)])
    let rUnreadable = boundedFind(unreadableTree, maxDepth: 10, maxNodes: 100, children: { ($0.children, $0.unreadable) }, matches: { $0.match })
    guard rUnreadable.truncated && !unique(rUnreadable) else {
        FileHandle.standardError.write(Data("unreadableTree failed".utf8)); exit(1)
    }
    print("self-test ok")
    exit(0)
}

func checkSession(_ cleanup: () -> Void = {}) {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          session["CGSSessionScreenIsLocked"] as? Bool != true,
          session["kCGSSessionOnConsoleKey"] as? Bool != false else {
        cleanup()
        restoreFocus()
        FileHandle.standardError.write(Data("Unlock the Mac before starting a Claude Desktop turn.".utf8))
        exit(75)
    }
}
checkSession()
guard AXIsProcessTrusted() else { refuse("Allow Accessibility for the app running the bridge in macOS System Settings.") }
func typing() -> Bool {
    CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown) < 1.5
}
func interacting() -> Bool {
    let events: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .leftMouseDragged, .scrollWheel]
    return typing() || events.contains { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) < 1.5 }
}
func deferIfTyping() {
    if interacting() { restoreFocus(); exit(75) }
}
let idleCheck = CommandLine.arguments.dropFirst().elementsEqual(["--check-idle"])
if idleCheck { deferIfTyping() }
let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.anthropic.claudefordesktop")
if idleCheck || CommandLine.arguments.dropFirst().elementsEqual(["--check"]) {
    guard apps.count <= 1 else { refuse("Multiple Claude Desktop processes.") }
    print(apps.isEmpty ? "closed" : "running")
    exit(0)
}
guard apps.count == 1, let app = apps.first, CommandLine.arguments.count == 4 else { refuse("Claude Desktop unavailable.") }
let root = AXUIElementCreateApplication(app.processIdentifier)
let expected = "https://claude.ai/epitaxy/" + CommandLine.arguments[1]
func page() -> AXUIElement? {
    guard let window = element(root, "AXFocusedWindow") else { return nil }
    let found = find(window, "AXWebArea")
    if found.truncated { refuse("Claude window tree exceeded traversal limit; refusing to act on an incomplete view.") }
    guard found.elements.count == 1, let page = found.elements.first, let url = value(page, "AXURL") as? URL,
          url.absoluteString == expected else { return nil }
    return page
}

let background = CommandLine.arguments[3] == "background"
let prompt = CommandLine.arguments[2]
guard prompt.hasPrefix("Agent review bridge connection check ["), !prompt.contains("\n") else { refuse("Invalid probe.") }

let promptLabels: Set<String> = [
    "Prompt", "Message", "Reply",
    "İstem", "Mesaj", "Yanıt",
    "Mensaje", "Nachricht", "Messaggio", "Mensagem", "Сообщение",
    "プロンプト", "メッセージ", "提示", "消息", "메시지"
]
let sendLabels: Set<String> = [
    "Send", "Send message", "Submit",
    "Gönder", "Enviar", "Senden", "Envoyer", "Invia", "Отправить",
    "送信", "发送", "전송"
]

func wake() {
    if background { deferIfTyping() }
    let previous = NSWorkspace.shared.frontmostApplication
    if previous != app { restore = previous }
    app.activate()
    defer { restoreFocus() }
    // Ends on its own before the bridge's time limit, so focus is given back.
    let until = Date().addingTimeInterval(8)
    while Date() < until {
        usleep(150_000)
        checkSession()
        guard app.isActive, let target = page() else { continue }
        // Fail closed for an unknown translation, truncated traversal, or ambiguous composer.
        let foundFields = find(target, "AXTextArea")
        // Desktop shows its voice button in Send's place while the composer is
        // empty: no Send counts as a disabled one. Unknown (nil): cut short or two.
        func sendEnabled() -> Bool? {
            let found = find(target, "AXButton")
            let sends = found.elements.filter { sendLabels.contains(label($0)) }
            guard !found.truncated, sends.count <= 1 else { return nil }
            guard let send = sends.first else { return false }
            return value(send, "AXEnabled") as? Bool
        }
        if foundFields.truncated {
            refuse("Claude UI tree exceeded traversal limit; refusing to act on an incomplete view.")
        }
        let fields = foundFields.elements.filter { promptLabels.contains(label($0)) }
        guard fields.count == 1, let field = fields.first else { continue }
        guard let draft = value(field, "AXValue") as? String, let enabled = sendEnabled() else { continue }
        guard ["", "\n"].contains(draft), !enabled else {
            // Retrying here would repeatedly take focus while the draft remains.
            refuse("Claude has a draft or attachment. Nothing sent.")
        }
        guard AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue) == .success else { continue }
        usleep(100_000)
        func focused() -> Bool {
            guard app.isActive, let current = page(), CFEqual(current, target),
                  let focus = element(root, "AXFocusedUIElement") else { return false }
            return CFEqual(focus, field)
        }
        if background { deferIfTyping() }
        guard focused(), value(field, "AXValue") as? String == draft, sendEnabled() == false,
              AXUIElementSetAttributeValue(field, "AXValue" as CFString, prompt as CFString) == .success else { refuse("Claude focus changed.") }
        usleep(300_000)
        func clearOwnDraft() {
            // Only clear if the field still holds our exact nonce-bound probe text.
            // Do not require app.isActive, so a focus switch mid-probe cannot leave
            // our connection check stuck as a draft.
            if [prompt, prompt + "\n", prompt + "\n\n"].contains(text(field, "AXValue")) {
                AXUIElementSetAttributeValue(field, "AXValue" as CFString, "" as CFString)
            }
        }
        checkSession(clearOwnDraft)
        if typing() || (background && interacting()) {
            clearOwnDraft()
            if background { restoreFocus(); exit(75) }
            refuse("Keyboard in use. Check the draft.")
        }
        guard focused(), [prompt, prompt + "\n"].contains(text(field, "AXValue")), sendEnabled() == true else {
            clearOwnDraft()
            refuse("Claude composer changed. Check the draft.")
        }
        // Electron reports AXPress success without submitting. Send Return
        // only to Claude, never to the system-wide keyboard event stream.
        for down in [true, false] {
            let key = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: down)
            key?.flags = []
            key?.postToPid(app.processIdentifier)
        }
        for _ in 0..<15 {
            usleep(100_000)
            if let remaining = value(field, "AXValue") as? String, ["", "\n"].contains(remaining) { return }
            guard app.isActive, let current = page(), CFEqual(current, target) else {
                refuse("Claude focus changed after Return. Check the draft before retrying.")
            }
        }
        clearOwnDraft()
        refuse("Claude did not submit the connection check. Check the Return key setting.")
    }
    refuse("Could not verify the focused Claude Code chat and empty composer.")
}
wake()
