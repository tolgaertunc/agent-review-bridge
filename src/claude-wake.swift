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

func find(_ parent: AXUIElement, _ role: String, _ name: String? = nil) -> [AXUIElement] {
    if text(parent, "AXRole") == role, name == nil || text(parent, "AXTitle") == name { return [parent] }
    let children = value(parent, "AXChildren") as? [AXUIElement] ?? []
    return children.flatMap { find($0, role, name) }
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
    let pages = find(window, "AXWebArea")
    guard pages.count == 1, let page = pages.first, let url = value(page, "AXURL") as? URL,
          url.absoluteString == expected else { return nil }
    return page
}

let background = CommandLine.arguments[3] == "background"
let prompt = CommandLine.arguments[2]
guard prompt.hasPrefix("Agent review bridge connection check ["), !prompt.contains("\n") else { refuse("Invalid probe.") }

func wake() {
    if background { deferIfTyping() }
    let previous = NSWorkspace.shared.frontmostApplication
    if previous != app { restore = previous }
    app.activate()
    defer { restoreFocus() }
    for _ in 0..<30 {
        usleep(150_000)
        checkSession()
        guard app.isActive, let target = page() else { continue }
        // Fail closed for an unknown translation or an ambiguous composer.
        let fields = find(target, "AXTextArea").filter { ["Prompt", "İstem", "Mesaj", "Mensaje"].contains(text($0, "AXTitle")) }
        let buttons = find(target, "AXButton").filter { ["Send", "Gönder", "Enviar"].contains(text($0, "AXTitle")) }
        guard fields.count == 1, buttons.count == 1, let field = fields.first, let send = buttons.first else { continue }
        guard let draft = value(field, "AXValue") as? String, let enabled = value(send, "AXEnabled") as? Bool else { continue }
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
        guard focused(), value(field, "AXValue") as? String == draft, value(send, "AXEnabled") as? Bool == false,
              AXUIElementSetAttributeValue(field, "AXValue" as CFString, prompt as CFString) == .success else { refuse("Claude focus changed.") }
        usleep(300_000)
        func clearOwnDraft() {
            if focused(), [prompt, prompt + "\n", prompt + "\n\n"].contains(text(field, "AXValue")) {
                AXUIElementSetAttributeValue(field, "AXValue" as CFString, "" as CFString)
            }
        }
        checkSession(clearOwnDraft)
        if typing() || (background && interacting()) {
            clearOwnDraft()
            if background { restoreFocus(); exit(75) }
            refuse("Keyboard in use. Check the draft.")
        }
        guard focused(), text(field, "AXValue") == prompt, value(send, "AXEnabled") as? Bool == true else {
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
            guard app.isActive, let current = page(), CFEqual(current, target) else {
                refuse("Claude focus changed after Return. Check the draft before retrying.")
            }
            if let remaining = value(field, "AXValue") as? String, ["", "\n"].contains(remaining) { return }
        }
        clearOwnDraft()
        refuse("Claude did not submit the connection check. Check the Return key setting.")
    }
    refuse("Could not verify the focused Claude Code chat and empty composer.")
}
wake()
