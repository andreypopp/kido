import AppKit
import KoClientKit
import WebKit
import GhosttyKit
import XCTest
import SnapshotTesting
import QuickLookUI
import KoModel
import KoClient
import SidebarFeed
import PaneGeometry
@testable import Kido

@MainActor private final class PreviewTestWindow: NSWindow {
    var key = false
    var responder: NSResponder?
    override var firstResponder: NSResponder? { responder ?? super.firstResponder }
    override var isKeyWindow: Bool { key }
}

@MainActor private final class WebviewMenuProbe: NSObject {
    var keys: [String] = []
    @objc func invoke(_ sender: NSMenuItem) { keys.append(sender.keyEquivalent) }
}

@MainActor final class WebviewPaneTests: AppWindowCase {
    private func webviewEqual(_ web: WKWebView, _ script: String, _ expected: String) async throws {
        let actual = try await webviewJS(web, script)
        XCTAssertEqual(actual, expected, script)
    }

    private func webviewStart(gates: Bool = false, toy supplied: WebviewToy? = nil) async throws -> PaneView {
        let toy = try supplied ?? WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let config = directory.appendingPathComponent("webview.yaml")
        try "app: {webview: {keep_hidden: 4}}\n".write(to: config, atomically: true, encoding: .utf8)
        try await start(configFile: config.path, pane: "'\(tools.ko)' webview enter --path '\(gates ? "/?gates" : "/")'; exec '\(tools.ko)' webview serve --socket '\(toy.path)'")
        let pane = try XCTUnwrap(terminal?.displayedPanes.first)
        try await wait("webview page loaded") { pane.webviewView?.browser.isLoading == false && pane.webviewView?.browser.url != nil }
        let web = try XCTUnwrap(pane.webviewView?.browser)
        XCTAssertEqual(web.configuration.writingToolsBehavior, .none)
        let result = try await webviewJS(web, "Promise.all([window.echo,window.sandbox])")
        XCTAssertTrue(result.contains("hello"), result)
        try await webviewEqual(web, "window.ready", "true")
        return pane
    }

    private func recordPane(_ toy: WebviewToy, initial: String) -> String {
        let ko = "'\(tools.ko)'"
        let script = "printf '\\033]7501;state=idle:app=koa\\007'; \(ko) api --stream \"/panes/$KO_PANE/messages\" </dev/null >/dev/null & "
            + ["x", "y"].map { id in
                "echo '{\"type\":\"set\",\"id\":\"\(id)\",\"state\":\"idle\",\"selectable\":true}' | \(ko) api --input - \"/panes/$KO_PANE/status\" >/dev/null; "
            }.joined()
            + "\(ko) webview enter --path '/held?view=\(initial)'; exec \(ko) webview serve --socket '\(toy.path)'"
        return koPane(script)
    }

    private func recordPage(initial: String, keepHidden: Int = 4, other: ((WebviewToy) -> String)? = nil,
                            check: (WindowOwner, WebviewToy) async throws -> Void) async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("record.sock").path)
        try await toy.start()
        defer { toy.stop() }
        let config = directory.appendingPathComponent("records.yaml")
        try "app: {webview: {keep_hidden: \(keepHidden)}}\n".write(to: config, atomically: true, encoding: .utf8)
        try loadRuntime(configFile: config.path)
        _ = try await KoServer.launch(dir: directory.path)
        let shell = other.map { #",{"name":"shell","tree":\#($0(toy))}"# } ?? ""
        try await koPut(directory.path, #"[{"name":"visual","windows":[{"name":"records","tree":\#(recordPane(toy, initial: initial))}\#(shell)]}]"#)
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path
        owner.start()
        defer { owner.close() }
        let list = owner.sidebar.list
        try await wait("record page and sidebar ready") {
            toy.heldDocumentCount == 1 && list.visualRows.contains { $0.target != nil }
                && owner.testSession?.activePane?.webviewView != nil
        }
        let pane = try XCTUnwrap(list.visualRows.first { $0.target != nil })
        let position = try XCTUnwrap(pane.target)
        list.setExpanded(pane.id, true)
        try await wait("both record picks are offered and in the directory") {
            let records = owner.connection.model?.pane(position.pane)?.status?.programStatus.records.map(\.id) ?? []
            return list.visualRows.filter { $0.pick != nil }.count == 2 && records.contains("x") && records.contains("y")
        }
        try await check(owner, toy)
    }

    func testReloadedPageThatShowsRootUnmarksTheRecord() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            list.press(x)
            try await wait("the first document reports x") { host.selectedRecord == .record("x") }
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            host.reload()
            try await wait("the replacement request reaches the server") { toy.heldDocumentCount == 1 }
            toy.releaseDocuments(append: "<script>window.ko.select('')</script>")
            try await wait("the replacement document finishes") { host.visualDocuments == 2 }
            let instance = try XCTUnwrap(owner.snapshot?.serverInstance)
            XCTAssertEqual(owner.shownRecords(.init(place: owner.connection.id, instance: instance, session: position.session))[position.pane], .root)
            try await wait("the root marks the pane") { list.visualRows.first { $0.focused }?.id == .pane(position.session, position.pane) }
        }
    }

    func testPickMarksUntilThePageReports() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            toy.releaseDocuments()
            try await wait("the page reports root") { host.selectedRecord == .root }
            _ = try await webviewJS(host.browser, "(window.switching=new Promise(done=>window.switched=done),true)")
            list.press(x)
            try await webviewUntil(host.browser, "selectCalls.length === 1")
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            _ = try await webviewJS(host.browser, "(window.ko.select('y'),true)")
            try await wait("the page reports y") { host.selectedRecord == .record("y") }
            try await wait("the page's answer marks y") { list.visualRows.first { $0.focused }?.pick?.record == "y" }
        }
    }

    func testDocumentPickCanReportAnUnchangedLocationBeforeFinish() async throws {
        try await checkDocumentReportBeforeFinish(record: "")
    }

    func testDocumentPickCanReportAChangedLocationBeforeFinish() async throws {
        try await checkDocumentReportBeforeFinish(record: "y")
    }

    private func checkDocumentReportBeforeFinish(record: String) async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            list.press(x)
            try await wait("the pending pick marks x") { list.visualRows.first { $0.focused }?.id == x }
            host.reload()
            try await wait("the document with the initial pick reaches the server") { toy.heldDocumentCount == 2 }
            toy.releaseDocuments(append: #"<img src="/images/held">"#)
            try await wait("the new document commits with an image held") { toy.previews.contains("/images/held") }
            try await webviewEqual(host.browser, "window.seed", "\"x\"")
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            XCTAssertNil(host.selectedRecord)
            _ = try await webviewJS(host.browser, "(window.ko.select('\(record)'),true)")
            let row = if record.isEmpty { SidebarRow.ID.pane(position.session, position.pane) }
                else { try XCTUnwrap(list.visualRows.first { $0.pick?.record == record }).id }
            try await wait("the report marks the page's actual view") { list.visualRows.first { $0.focused }?.id == row }
            XCTAssertEqual(host.visualDocuments, 0)
        }
    }

    private func focusedTitle(_ list: SidebarView) -> String? { list.visualRows.first { $0.focused }?.title }

    func testASuppliedRecordHasARowWhileItsPageSelectsIt() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            let pane = SidebarRow.ID.pane(position.session, position.pane)
            func supplied() -> SidebarRow? { list.visualRows.first { ["Old", "Older"].contains($0.title) } }
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.ko.select({id:'old',title:'Old',label:'2',colour:1}),true)")
            try await wait("the supplied row is marked") { self.focusedTitle(list) == "Old" }
            XCTAssertEqual(supplied()?.label, "2")
            _ = try await webviewJS(host.browser, "(window.ko.select('x'),true)")
            try await wait("the row goes with the selection") { list.visualRows.first { $0.focused }?.pick?.record == "x" && supplied() == nil }
            _ = try await webviewJS(host.browser, "(window.ko.select(undefined),true)")
            try await wait("no record marks the pane") { list.visualRows.first { $0.focused }?.id == pane }
            _ = try await webviewJS(host.browser, "(window.ko.select({id:'old',title:'Old'}),true)")
            try await wait("the supplied row is back") { self.focusedTitle(list) == "Old" }

            host.reload()
            try await wait("the replacement request reaches the server") { toy.heldDocumentCount == 1 }
            XCTAssertEqual(focusedTitle(list), "Old")
            func held() -> Int { toy.previews.filter { $0 == "/images/held" }.count }
            toy.releaseDocuments(append: #"<img src="/images/held">"#)
            try await wait("the new document commits with an image held") { held() == 1 }
            _ = try await webviewJS(host.browser, "true")
            XCTAssertEqual(host.visualDocuments, 1)
            XCTAssertEqual(focusedTitle(list), "Old")
            _ = try await webviewJS(host.browser, "(window.ko.select({id:'old',title:'Older'}),true)")
            toy.releasePreviews()
            try await wait("the new document's fields") { host.visualDocuments == 2 && self.focusedTitle(list) == "Older" }

            host.webViewWebContentProcessDidTerminate(host.browser)
            try await wait("the request after the process ended") { toy.heldDocumentCount == 1 }
            toy.releaseDocuments(append: #"<img src="/images/held">"#)
            try await wait("the next document commits with an image held") { held() == 2 }
            _ = try await webviewJS(host.browser, "true")
            XCTAssertEqual(host.visualDocuments, 2)
            XCTAssertEqual(focusedTitle(list), "Older")
            toy.releasePreviews()
            try await wait("its document finishes") { host.visualDocuments == 3 }

            WebviewPaneView.fieldsLimit = 0.05
            defer { WebviewPaneView.fieldsLimit = 1 }
            host.reload()
            try await wait("the next request reaches the server") { toy.heldDocumentCount == 1 }
            XCTAssertEqual(focusedTitle(list), "Older")
            toy.releaseDocuments()
            try await wait("a document that selects nothing loses the row") {
                host.visualDocuments == 4 && supplied() == nil && list.visualRows.first { $0.focused }?.id == pane
            }
        }
    }

    func testAPickWithNoListenerLeavesTheMarkWithThePage() async throws {
        try await recordPage(initial: "&deaf") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            let pane = SidebarRow.ID.pane(position.session, position.pane)
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            list.press(x)
            try await wait("the pick marks x before the load") { list.visualRows.first { $0.focused }?.id == x }
            toy.releaseDocuments()
            try await wait("the page refuses the pick before the load") {
                host.visualDocuments == 1 && list.visualRows.first { $0.focused }?.id == pane
            }
            _ = try await webviewJS(host.browser, "(window.ko.select('y'),true)")
            try await wait("the page shows y") { list.visualRows.first { $0.focused }?.pick?.record == "y" }
            let before = host.serial
            list.press(x)
            // The mark is on x from the pick's count to its end.
            try await wait("the finished page keeps its own view") { host.serial == before + 1 && list.visualRows.first { $0.focused }?.pick?.record == "y" }
        }
    }

    func testOnlyTheLastPickReachesAStartingPage() async throws {
        try await recordPage(initial: "&deaf") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            host.visualFeedScript = "window.addEventListener('DOMContentLoaded', event => event.stopImmediatePropagation(), {capture:true, once:true})"
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            list.press(x)
            try await wait("the document starts with a pick") { host.serial == 1 }
            toy.releaseDocuments(append: #"""
            <script>
            const pick = window.__koPick;
            window.__koPick = (...args) => {
              window.lastPick = args[1];
              const schedule = window.setTimeout;
              window.setTimeout = callback => queueMicrotask(callback);
              try { return pick(...args) } finally { window.setTimeout = schedule }
            };
            </script>
            """#)
            try await wait("the document finishes before the listener starts") { host.visualDocuments == 1 }
            try await webviewUntil(host.browser, "window.lastPick === 1")
            try await webviewEqual(host.browser, "window.ko.selected?.id ?? null", #""x""#)
            for id in ["x", "y"] {
                let before = host.serial
                list.press(try XCTUnwrap(list.visualRows.first { $0.pick?.record == id }).id)
                try await webviewUntil(host.browser, "window.lastPick === \(before + 1)")
            }
            _ = try await webviewJS(host.browser, #"""
            (() => {
              window.ko.onSelect(record => selectCalls.push(record.id));
              document.dispatchEvent(new Event('DOMContentLoaded'));
              return true;
            })()
            """#)
            try await wait("the page accepts y") { host.selectedRecord == .record("y") }
            try await webviewEqual(host.browser, "selectCalls", #"["y"]"#)
        }
    }

    func testEachPickRunsTheListeners() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.ko.select({id:'y',title:'Mine'}),window.ko.select({id:'old',title:'Old'}),true)")
            try await wait("the supplied row is marked") { self.focusedTitle(list) == "Old" }
            list.press(try XCTUnwrap(list.visualRows.first { $0.title == "Old" }).id)
            try await webviewUntil(host.browser, "selectCalls.join() === 'old'")
            XCTAssertEqual(focusedTitle(list), "Old")
            _ = try await webviewJS(host.browser, "(window.switching=new Promise(done=>window.switched=done),true)")
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            list.press(x)
            try await webviewUntil(host.browser, "selectCalls.join() === 'old,x'")
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            list.press(x)
            try await webviewUntil(host.browser, "selectCalls.join() === 'old,x,x'")
            _ = try await webviewJS(host.browser, "(window.switched(),window.switching=undefined,true)")
            try await wait("the supplied row goes with the selection") { !list.visualRows.contains { $0.title == "Old" } }
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            list.press(x)
            try await webviewUntil(host.browser, "selectCalls.join() === 'old,x,x,x'")
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        }
    }

    func testTheMemoryOfAPlaceKeepsNoSuppliedFields() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let pane = try XCTUnwrap(owner.testSession?.activePane)
            let first = try XCTUnwrap(pane.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            toy.releaseDocuments()
            try await wait("the first document finishes") { first.visualDocuments == 1 }
            _ = try await webviewJS(first.browser, "(window.ko.select({id:'old',title:'Old'}),true)")
            try await wait("the supplied row is marked") { self.focusedTitle(list) == "Old" }
            let surface = try XCTUnwrap(owner.connection.model?.pane(position.pane)?.surface)
            pane.releaseWebview()
            pane.updateSurface(surface)
            let host = try XCTUnwrap(pane.webviewView)
            XCTAssertFalse(host === first)
            try await wait("the replacement requests its document") { toy.heldDocumentCount == 1 }
            toy.releaseDocuments()
            try await wait("the replacement finishes") { host.visualDocuments == 1 }
            try await webviewEqual(host.browser, "window.seed", "\"old\"")
            XCTAssertFalse(list.visualRows.contains { $0.title == "Old" })
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, .pane(position.session, position.pane))
        }
    }

    func testASelectFromBeforeAPickIsDropped() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            toy.releaseDocuments()
            try await wait("the page shows root") { host.selectedRecord == .root }
            _ = try await webviewJS(host.browser, "(window.switching=new Promise(done=>window.switched=done),true)")
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            let before = host.serial
            list.press(x)
            try await webviewUntil(host.browser, "selectCalls.join() === 'x'")
            XCTAssertEqual(host.serial, before + 1)
            host.receive(after: before, selected: #"{"id":"y"}"#)
            XCTAssertEqual(host.selectedRecord, .root)
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            host.receive(after: host.serial, selected: #"{"id":"y"}"#)
            XCTAssertEqual(host.selectedRecord, .record("y"))
            try await wait("the answer ends the pick") { list.visualRows.first { $0.focused }?.pick?.record == "y" }
        }
    }

    func testSelectsOfOneTurnUpdateTheSidebarOnce() async throws {
        try await recordPage(initial: "") { owner, toy in
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let pane = try XCTUnwrap(host.pane)
            toy.releaseDocuments()
            try await wait("the page shows root") { host.selectedRecord == .root && host.visualDocuments == 1 }
            // The reply to this comes after the reply to the finish call.
            _ = try await webviewJS(host.browser, "true")
            await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
            var updates = 0
            let forward = pane.recordChanged
            pane.recordChanged = {
                updates += 1
                forward()
            }
            defer { pane.recordChanged = forward }
            for label in 1...5 { host.receive(after: host.serial, selected: #"{"id":"old","title":"Old","label":"\#(label)"}"#) }
            XCTAssertEqual(updates, 0)
            try await wait("the sidebar shows the last label") { owner.sidebar.list.visualRows.first { $0.title == "Old" }?.label == "5" }
            XCTAssertEqual(updates, 1)
        }
    }

    func testTheScriptRefusesWhatTheParserRefuses() async throws {
        try await recordPage(initial: "") { owner, toy in
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            let taken = try await webviewJS(host.browser, """
                (()=>{
                  window.ko.select({id:'keep',title:'Keep'});
                  let before=window.ko.selected;const long=count=>'a'.repeat(count);
                  const fields=[{app:'koa'},{started:1},{selectable:true},{closeable:false},{promptable:false},
                    {title:''},{title:long(193)},{title:'a\\nb'},{title:1},{title:'\\ud800'},{msg:''},{msg:long(2049)},{msg:'a\\udc00'},
                    {label:''},{label:long(17)},{label:'\\ud800'},{colour:6},{colour:-1},{colour:1.5},{progress:101},{progress:-1},
                    {state:'x'},{kind:'x'},{extra:1n},{toJSON:()=>undefined}];
                  const refused=fields.map(field=>({id:'a',...field})).concat([{},{id:1},{id:long(33)},{id:'a b'},{id:'a//b'},
                    {id:Array(9).fill('a').join('/')},{id:[long(32),long(32),long(32),long(30)].join('/')},null,5]);
                  return refused.flatMap((record,index)=>{
                    try{window.ko.select(record)}catch(error){if(error instanceof TypeError&&window.ko.selected===before)return[]}
                    window.ko.select(before);before=window.ko.selected;
                    return[index];
                  });
                })()
                """)
            XCTAssertEqual(taken, "[]")
        }
    }

    func testAPickThatThePageRejectsEndsAtOnce() async throws {
        WebviewPaneView.pickLimit = 30
        defer { WebviewPaneView.pickLimit = 1 }
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.calls=0,window.__koPick=()=>{calls++;return Promise.reject(Error('no'))},true)")
            list.press(try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id)
            try await webviewUntil(host.browser, "calls === 1")
            try await wait("the pick ends", within: 5) { list.visualRows.first { $0.focused }?.id == .pane(position.session, position.pane) }
            for _ in 1...3 { host.receive(after: host.serial, selected: #"{"id":""}"#) }
            try await webviewEqual(host.browser, "window.calls", "1")
        }
    }

    func testACallThatFailsWhileThePageLoadsAgainKeepsThePick() async throws {
        WebviewPaneView.pickLimit = 0
        defer { WebviewPaneView.pickLimit = 1 }
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.__koPick=()=>new Promise((_,reject)=>window.reject=reject),true)")
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            list.press(x)
            try await webviewUntil(host.browser, "typeof window.reject === 'function'")
            host.webViewWebContentProcessDidTerminate(host.browser)
            try await wait("the page loads again") { toy.heldDocumentCount == 1 }
            _ = try await webviewJS(host.browser, "(window.reject(Error('gone')),true)")
            _ = try await webviewJS(host.browser, "true")
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
            toy.releaseDocuments()
            try await wait("the new document has the pick") { host.visualDocuments == 2 && host.selectedRecord == .record("x") }
        }
    }

    func testAPaneWithNoRootRecordEndsTheOldFields() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(owner.snapshot?.client)
            @MainActor func status(_ report: String) async throws {
                let file = directory.appendingPathComponent("status.json")
                try report.write(to: file, atomically: true, encoding: .utf8)
                _ = try await ko(["api", "--input", file.path, "/panes/\(position.pane)/status"], dir: directory.path)
            }
            @MainActor func restoreRoot(_ record: String) async throws {
                try await status(#"{"type":"set","id":"","state":"idle","app":"koa"}"#)
                try await status(#"{"type":"set","id":"\#(record)","state":"idle","selectable":true}"#)
                list.setExpanded(.pane(position.session, position.pane), true)
                try await wait("the pane has a root again") { list.visualRows.contains { $0.title == record } }
            }
            @MainActor func dropRoot() async throws {
                try await status(#"{"type":"clear","id":""}"#)
                try await wait("the records go") { !list.visualRows.contains { $0.pick != nil } }
            }
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.ko.select({id:'old',title:'Old'}),true)")
            try await wait("the supplied row is marked") { self.focusedTitle(list) == "Old" }
            try await dropRoot()
            try await restoreRoot("own")
            XCTAssertTrue(list.visualRows.contains { $0.title == "Old" }, "the document's own fields stay")

            host.reload()
            try await wait("the replacement request reaches the server") { toy.heldDocumentCount == 1 }
            toy.releaseDocuments(append: #"<img src="/images/held">"#)
            try await wait("the new document commits with an image held") { toy.previews.contains("/images/held") }
            _ = try await webviewJS(host.browser, "true")
            try await dropRoot()
            try await restoreRoot("other")
            XCTAssertFalse(list.visualRows.contains { $0.title == "Old" }, "the old document's fields are gone")
            XCTAssertEqual(host.selectedRecord, .record("old"))
        }
    }

    func testEachWindowMarksItsOwnPage() async throws {
        try await recordPage(initial: "") { owner, toy in
            let sibling = privateOwner(host: .local, connection: owner.connection, runtime: runtime)
            defer { sibling.close() }
            let second = sibling.sidebar.list
            try await wait("both pages request a document") {
                toy.heldDocumentCount == 2 && second.visualRows.contains { $0.target != nil }
            }
            second.setExpanded(try XCTUnwrap(second.visualRows.first { $0.target != nil }).id, true)
            let a = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let b = try XCTUnwrap(sibling.testSession?.activePane?.webviewView)
            let position = try XCTUnwrap(sibling.snapshot?.client)
            toy.releaseDocuments()
            try await wait("both pages finish") { a.visualDocuments == 1 && b.visualDocuments == 1 }
            _ = try await webviewJS(b.browser, "(selectCalls.length=0,true)")
            _ = try await webviewJS(a.browser, "(window.ko.select('y'),true)")
            try await wait("the first sidebar marks y") { owner.sidebar.list.visualRows.first { $0.focused }?.pick?.record == "y" }
            XCTAssertEqual(second.visualRows.first { $0.focused }?.id, .pane(position.session, position.pane))
            try await webviewEqual(b.browser, "selectCalls", "[]")
        }
    }

    func testAllSessionsPickReachesTheWindowShowingTheTarget() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("records.sock").path)
        try await toy.start()
        defer { toy.stop() }
        try loadRuntime()
        _ = try await KoServer.launch(dir: directory.path)
        let tree = recordPane(toy, initial: "")
        try await koPut(directory.path, #"[{"name":"a","windows":[{"name":"a","tree":\#(tree)}]},{"name":"b","windows":[{"name":"b","tree":\#(tree)}]}]"#)
        let app = AppDelegate(runtime: runtime)
        let source = try XCTUnwrap(app.open(.local, start: false))
        defer { app.owners.forEach { $0.close() } }
        source.sidebar.list.chooseFilter(.all)
        source.connection.testServerDir = directory.path
        source.start()
        try await wait("the first owner and directory are ready") {
            source.snapshot != nil && source.connection.model?.layout.layout.openSessions.count == 2
        }
        let first = try XCTUnwrap(source.snapshot)
        let secondSession = try XCTUnwrap(source.connection.model?.layout.layout.openSessions.first { $0.id != first.client.session })
        let presenter = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: first.serverInstance, session: secondSession.id)))
        try await wait("both pages request documents") {
            toy.heldDocumentCount == 2 && source.testSession?.activePane?.webviewView != nil && presenter.testSession?.activePane?.webviewView != nil
        }
        let sourcePage = try XCTUnwrap(source.testSession?.activePane?.webviewView)
        let targetPage = try XCTUnwrap(presenter.testSession?.activePane?.webviewView)
        let position = try XCTUnwrap(presenter.snapshot?.client)
        let list = source.sidebar.list
        let target = SessionMenuRow.Target(place: source.connection.id, instance: first.serverInstance, session: secondSession.id)
        try await wait("the caller lists the other pane") {
            list.visualEntries.contains { $0.id == .pane(target, .pane(position.session, position.pane)) }
        }
        list.setExpanded(target, .pane(position.session, position.pane), true)
        try await wait("the caller lists x in the other session") {
            list.visualRows.contains { $0.pick?.pane.pane == position.pane && $0.pick?.record == "x" }
        }
        let x = try XCTUnwrap(list.visualRows.first { $0.pick?.pane.pane == position.pane && $0.pick?.record == "x" }).id
        toy.releaseDocuments()
        try await wait("both documents finish") { sourcePage.visualDocuments == 1 && targetPage.visualDocuments == 1 }
        let index = try XCTUnwrap(list.visualEntries.firstIndex { $0.id == .pane(target, x) })
        list.visualTable.selectRowIndexes([index], byExtendingSelection: false)
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: source.window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        list.visualTable.keyDown(with: event)
        try await webviewUntil(targetPage.browser, "window.selectCalls?.length === 1")
        try await webviewEqual(targetPage.browser, "selectCalls", "[\"x\"]")
        try await webviewEqual(sourcePage.browser, "selectCalls", "[]")
        XCTAssertEqual(source.snapshot?.client.session, first.client.session)
    }

    func testColdSidebarPickSurvivesAnotherPagesRootReport() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("cold-record.sock").path)
        try await toy.start()
        defer { toy.stop() }
        try loadRuntime()
        _ = try await KoServer.launch(dir: directory.path)
        try await koPut(directory.path, #"[{"name":"visual","windows":[{"name":"shell","tree":\#(koPane("exec /bin/sh"))},{"name":"records","tree":\#(recordPane(toy, initial: ""))}]}]"#)
        let app = AppDelegate(runtime: runtime)
        app.testConfigureConnection = { [directory] in $0.testServerDir = directory.path }
        let owner = try XCTUnwrap(app.open(.local, start: false))
        defer { app.owners.forEach { $0.close() } }
        owner.start()
        let list = owner.sidebar.list
        try await wait("the sidebar lists the hidden record pane") { list.visualRows.contains { $0.expandable && $0.target != nil } }
        let row = try XCTUnwrap(list.visualRows.first { $0.expandable && $0.target != nil })
        let position = try XCTUnwrap(row.target)
        let instance = try XCTUnwrap(owner.snapshot?.serverInstance)
        list.setExpanded(row.id, true)
        try await wait("the sidebar offers x") { list.visualRows.contains { $0.pick?.record == "x" } }
        let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
        XCTAssertNotEqual(owner.snapshot?.client.pane, position.pane)
        XCTAssertNil(owner.testSession?.pane(position.pane)?.webviewView)

        let sibling = privateOwner(host: .local, connection: owner.connection, runtime: runtime, start: false)
        defer { sibling.close() }
        sibling.selectInitially(.init(instance: instance, session: position.session, selection: .pane(position)))
        sibling.start()
        try await wait("the sibling requests a document") { toy.heldDocumentCount == 1 }
        toy.releaseDocuments()
        let siblingPage = try XCTUnwrap(sibling.testSession?.activePane?.webviewView)
        try await wait("the sibling document finishes") { siblingPage.visualDocuments == 1 }
        _ = try await webviewJS(siblingPage.browser, "(window.ko.select('y'), true)")
        try await wait("the sibling shows y") { siblingPage.selectedRecord == .record("y") }

        list.press(x)
        try await wait("the sidebar click selects the cold pane in its own window") {
            owner.snapshot?.client.pane == position.pane && toy.heldDocumentCount == 1
        }
        XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        let pane = try XCTUnwrap(owner.testSession?.activePane)
        let first = try XCTUnwrap(pane.webviewView)
        var reports: [String] = []
        let forwardReport = pane.recordSelected
        pane.recordSelected = { record in
            reports.append(record)
            forwardReport(record)
        }
        defer { pane.recordSelected = forwardReport }
        toy.releaseDocuments(append: #"<img src="/images/held">"#)
        try await wait("the cold document commits but does not finish") { toy.previews.contains("/images/held") }
        XCTAssertEqual(first.visualDocuments, 0)
        XCTAssertNil(first.selectedRecord)
        XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        _ = try await webviewJS(siblingPage.browser, "(window.ko.select(''), true)")
        try await wait("the sibling reports All topics before the cold page finishes") { siblingPage.selectedRecord == .root }
        XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        let surface = try XCTUnwrap(owner.connection.model?.pane(position.pane)?.surface)
        pane.releaseWebview()
        XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        pane.updateSurface(surface)
        let host = try XCTUnwrap(pane.webviewView)
        XCTAssertFalse(host === first)
        try await wait("the replacement requests its document") { toy.heldDocumentCount == 1 }
        XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        toy.releaseDocuments()
        try await wait("the cold document finishes") { host.visualDocuments == 1 }
        try await webviewEqual(host.browser, "[window.seed,selectCalls]", "[\"x\",[]]")
        try await wait("the replacement has x") { host.selectedRecord == .record("x") }
        XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        XCTAssertFalse(reports.isEmpty)
        XCTAssertEqual(reports.filter { $0 != "x" }, [])
    }

    func testCommittedDocumentIsUnknownUntilItReports() async throws {
        try await recordPage(initial: "x") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            toy.releaseDocuments()
            try await wait("the sidebar marks x") { list.visualRows.first { $0.focused }?.pick?.record == "x" }
            host.reload()
            try await wait("the replacement request reaches the server") { toy.heldDocumentCount == 1 }
            toy.releaseDocuments(append: #"<img src="/images/held">"#)
            try await wait("the replacement document commits with an image held") { toy.previews.contains("/images/held") }
            XCTAssertEqual(host.visualDocuments, 1)
            XCTAssertEqual(host.selectedRecord, .record("x"))
            XCTAssertEqual(list.visualRows.first { $0.focused }?.pick?.record, "x")
            try await webviewEqual(host.browser, "window.seed", "\"x\"")
            toy.releasePreviews()
            try await wait("the replacement document finishes") { host.visualDocuments == 2 }
            XCTAssertEqual(host.selectedRecord, .record("x"))
        }
    }

    func testReleasedHiddenPageRestoresItsViewByCommand() async throws {
        try await recordPage(initial: "", keepHidden: 0) { owner, toy in
            let session = try XCTUnwrap(owner.testSession)
            let pane = try XCTUnwrap(session.activePane)
            let host = try XCTUnwrap(pane.webviewView)
            let list = owner.sidebar.list
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            toy.releaseDocuments()
            try await wait("the first document finishes") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.ko.select('x'),true)")
            try await wait("the sidebar marks x") { list.visualRows.first { $0.focused }?.id == x }
            let surface = try XCTUnwrap(owner.connection.model?.pane(pane.pane)?.surface)
            pane.isHidden = true
            session.updateWebview()
            try await wait("the hidden page is released") { pane.webviewView == nil }
            pane.isHidden = false
            pane.updateSurface(surface)
            let replacement = try XCTUnwrap(pane.webviewView)
            XCTAssertFalse(replacement === host)
            try await wait("the replacement requests a document") { toy.heldDocumentCount == 1 }
            try await wait("the seed marks x") { list.visualRows.first { $0.focused }?.id == x }
            toy.releaseDocuments()
            try await wait("the replacement document finishes") { replacement.visualDocuments == 1 }
            try await webviewEqual(replacement.browser, "[window.seed,selectCalls]", "[\"x\",[]]")
            XCTAssertEqual(replacement.selectedRecord, .record("x"))
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, x)
        }
    }


    private func command(_ window: NSWindow, _ key: String, _ code: UInt16, mods: NSEvent.ModifierFlags = .command) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: mods, timestamp: 0,
                                      windowNumber: window.windowNumber, context: nil, characters: key,
                                      charactersIgnoringModifiers: key, isARepeat: false, keyCode: code))
    }

    func testHiddenRecordPageWaitsForPickedReport() async throws {
        try await recordPage(initial: "x", other: { toy in
            let web = self.koPane("'\(tools.ko)' webview enter --path '/?solid=0000ff'; exec '\(tools.ko)' webview serve --socket '\(toy.path)'")
            let terminal = self.koPane("exec /bin/sh")
            return #"{"split":"h","children":[\#(web),\#(terminal)]}"#
        }) { owner, toy in
            let session = try XCTUnwrap(owner.testSession)
            let pane = try XCTUnwrap(session.activePane)
            let page = try XCTUnwrap(pane.webviewView)
            let list = owner.sidebar.list
            let y = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "y" }).id
            let shell = try XCTUnwrap(owner.testModel?.layout.layout.windows.first { $0.name == "shell" }?.id)
            toy.releaseDocuments()
            try await wait("the page shows x") { page.selectedRecord == .record("x") && page.browser.alphaValue == 1 }
            _ = try await webviewJS(page.browser, "(window.switching=new Promise(done=>window.switched=done),true)")
            try XCTUnwrap(owner.testClient).select(KO_SELECT_WINDOW, shell)
            owner.showWindow(shell)
            try await wait("the loaded record pane is hidden") { pane.isHiddenOrHasHiddenAncestor && pane.webviewView === page }

            let window = try XCTUnwrap(owner.window)
            let source = try XCTUnwrap(session.windows[shell])
            try await wait("both source panes have content") {
                source.displayedPanes.contains { $0.webviewView?.finished == true } && source.displayedPanes.contains { $0.webviewView == nil && $0.visualReady && $0.visualInstalledPixels == $0.convertToBacking($0.bounds).size }
            }
            let text = try XCTUnwrap(source.displayedPanes.first { $0.webviewView == nil })
            let glyphs = String(repeating: "MMMMMMMMMMMMMMMMM\r\n", count: 10)
            XCTAssertTrue(text.feed(Data(("\u{1b}[48;2;0;0;0m\u{1b}[2J\u{1b}[H\u{1b}[38;2;0;255;0m" + glyphs).utf8)))
            await presentedFrame(text)
            XCTAssertEqual(text.renderedImage?.colorSpace?.name, CGColorSpace.displayP3)
            func colors(_ image: CGImage) -> (blue: Bool, green: Bool) {
                let bitmap = NSBitmapImageRep(cgImage: image)
                var blue = false, green = false
                for y in stride(from: 0, to: bitmap.pixelsHigh, by: 6) where !green || !blue {
                    for x in stride(from: 0, to: bitmap.pixelsWide, by: 6) {
                        guard let c = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                        if c.greenComponent - max(c.blueComponent, c.redComponent) > 0.25 { green = true }
                        if c.blueComponent - max(c.greenComponent, c.redComponent) > 0.25 { blue = true }
                    }
                }
                return (blue, green)
            }
            owner.testAttended = true
            var presentations: [@MainActor (Bool) -> Void] = []
            page.visualPresentation = { presentations.append($0) }
            list.press(y)
            let cover = try XCTUnwrap(owner.recordCover)
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, y)
            try await webviewUntil(page.browser, "selectCalls[0] === 'y'")
            try await wait("the retained pane is shown") { session.activePane === pane && !pane.isHiddenOrHasHiddenAncestor }
            XCTAssertTrue(window.firstResponder === cover)
            let image = try XCTUnwrap(cover.layer?.sublayers?.first?.contents)
            let (blue, green) = colors(image as! CGImage)
            XCTAssertTrue(blue, "The still must include the blue page.")
            XCTAssertTrue(green, "The still must include the green terminal glyphs.")
            XCTAssertFalse(window.makeFirstResponder(page.browser))
            XCTAssertNil(page.browser.inputContext)
            XCTAssertFalse(pane.canPerformMenuItem(NSMenuItem(title: "Find", action: #selector(PaneView.showFind(_:)), keyEquivalent: "f")))
            let key = try command(window, "f", 3)
            let before = page.visualKeyEvents
            XCTAssertFalse(session.performKeyEquivalent(with: key))
            XCTAssertEqual(page.visualKeyEvents, before)
            XCTAssertTrue(owner.attendedPanes.isEmpty)
            XCTAssertEqual(page.selectedRecord, .record("x"))
            XCTAssertTrue(presentations.isEmpty)
            owner.perform(.selectWindow(try XCTUnwrap(owner.snapshot?.client.session), WindowID(number: 999)))
            XCTAssertEqual(session.recordPick(pane.pane)?.record, "y", "A missing tab must not cancel the pick.")
            let center = page.convert(NSPoint(x: page.bounds.midX, y: page.bounds.midY), to: nil)
            XCTAssertTrue(window.contentView?.superview?.hitTest(center) === cover)
            _ = try await webviewJS(page.browser, "(window.switched(),true)")
            try await wait("the page answered y and WebKit has not presented it") { page.selectedRecord == .record("y") && presentations.count == 1 }
            XCTAssertNil(session.recordPick(pane.pane))
            XCTAssertTrue(owner.recordCover === cover)
            let root = try XCTUnwrap(list.visualRows.first { $0.target?.pane == pane.pane && $0.recordActivation == .root }).id
            list.press(root)
            let obsolete = try XCTUnwrap(presentations.first)
            obsolete(true)
            XCTAssertTrue(owner.recordCover === cover, "An old callback must not remove the still.")
            try await wait("the Inbox answered") { page.selectedRecord == .root && presentations.count == 2 }
            let size = page.browser.safeAreaRect.size
            window.setContentSize(NSSize(width: window.frame.width + 90, height: window.frame.height))
            try await wait("the new layout reaches the browser") { page.browser.safeAreaRect.size != size }
            let resized = try XCTUnwrap(presentations.last)
            resized(true)
            XCTAssertTrue(owner.recordCover === cover)
            XCTAssertEqual(presentations.count, 3)
            try XCTUnwrap(presentations.last)(true)
            XCTAssertNil(owner.recordCover)
            XCTAssertTrue(pane.webviewFocused)
            XCTAssertTrue(owner.attendedPanes.contains(pane.pane))
            XCTAssertEqual(list.visualRows.first { $0.focused }?.id, root)
        }
    }

    private func hiddenRecordPage(_ check: (WindowOwner, WebviewToy, PaneView, WebviewPaneView, SidebarRow.ID) async throws -> Void) async throws {
        try await recordPage(initial: "x", other: { _ in self.koPane("exec /bin/sh") }) { owner, toy in
            let session = try XCTUnwrap(owner.testSession)
            let pane = try XCTUnwrap(session.activePane)
            let page = try XCTUnwrap(pane.webviewView)
            let list = owner.sidebar.list
            let y = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "y" }).id
            let shell = try XCTUnwrap(owner.testModel?.layout.layout.windows.first { $0.name == "shell" }?.id)
            toy.releaseDocuments()
            try await wait("the retained page shows x") { page.finished && page.selectedRecord == .record("x") }
            try XCTUnwrap(owner.testClient).select(KO_SELECT_WINDOW, shell)
            owner.showWindow(shell)
            try await wait("the shell replaces x") {
                pane.isHiddenOrHasHiddenAncestor && session.activePane !== pane && owner.snapshot?.client.window == shell
            }
            try await check(owner, toy, pane, page, y)
        }
    }

    func testHiddenRecordRestartsWithThePickedSeed() async throws {
        try await hiddenRecordPage { owner, toy, pane, page, y in
            page.reload()
            try await wait("the retained browser is loading again") { !page.finished && toy.heldDocumentCount == 1 }
            owner.sidebar.list.press(y)
            XCTAssertNotNil(owner.recordCover)
            try await wait("the unfinished browser is replaced") { pane.webviewView !== page && toy.heldDocumentCount == 2 }
            XCTAssertNil(page.superview)
            let fresh = try XCTUnwrap(pane.webviewView)
            toy.releaseDocuments()
            try await wait("the new document has y") { fresh.finished && fresh.selectedRecord == .record("y") }
            try await webviewEqual(fresh.browser, "[window.seed,selectCalls]", "[\"y\",[]]")
        }
    }

    func testSameRecordAfterLeavingBeforePresentation() async throws {
        try await hiddenRecordPage { owner, toy, pane, page, y in
            let session = try XCTUnwrap(owner.testSession), window = try XCTUnwrap(owner.window)
            let source = try XCTUnwrap(owner.snapshot?.client)
            var presentations: [@MainActor (Bool) -> Void] = []
            page.visualPresentation = { presentations.append($0) }
            owner.sidebar.list.press(y)
            let cover = try XCTUnwrap(owner.recordCover)
            let before = session.bounds.size
            window.setContentSize(NSSize(width: window.frame.width + 90, height: window.frame.height))
            window.contentView?.layoutSubtreeIfNeeded()
            XCTAssertNotEqual(session.bounds.size, before)
            try await wait("the first y awaits presentation") { presentations.count == 1 }
            XCTAssertNotNil(cover.layer?.sublayers?.first?.contents, "A resize during capture must not discard the still.")
            owner.perform(.jump(source))
            try await wait("the shell is visible again") { owner.recordCover == nil && pane.isHiddenOrHasHiddenAncestor && session.activePane?.pane == source.pane }
            XCTAssertNil(page.superview, "A pane pick with no record must not reuse the unconfirmed browser.")
            owner.sidebar.list.press(y)
            try await wait("a new browser requests the same record") { pane.webviewView !== page && toy.heldDocumentCount == 1 }
            try XCTUnwrap(presentations.first)(true)
            let fresh = try XCTUnwrap(pane.webviewView)
            toy.releaseDocuments()
            try await wait("the second y has a fresh document") { fresh.finished && fresh.selectedRecord == .record("y") }
            try await webviewEqual(fresh.browser, "[window.seed,selectCalls]", "[\"y\",[]]")
        }
    }

    func testPaneRowAfterLeavingBeforeInboxPresentation() async throws {
        try await hiddenRecordPage { owner, toy, pane, page, _ in
            let list = owner.sidebar.list, source = try XCTUnwrap(owner.snapshot?.client)
            let root = try XCTUnwrap(list.visualRows.first { $0.target?.pane == pane.pane && $0.recordActivation == .root }).id
            var present: (@MainActor (Bool) -> Void)?
            page.visualPresentation = { present = $0 }
            list.press(root)
            try await wait("the Inbox awaits presentation") { page.selectedRecord == .root && present != nil }
            let row = try XCTUnwrap(list.visualRows.first { $0.id == root })
            XCTAssertNil(row.recordActivation)
            let snapshot = try XCTUnwrap(owner.snapshot)
            let target = SessionMenuRow.Target(place: owner.connection.id, instance: snapshot.serverInstance, session: snapshot.client.session)
            owner.perform(.jump(source))
            try await wait("the shell replaces the unconfirmed Inbox") { owner.recordCover == nil && owner.snapshot?.client == source }
            XCTAssertNil(page.superview)
            list.activateDestination(.init(target: target, selection: .pane(snapshot.client, record: row.recordActivation)), .pane)
            try await wait("the pane row starts a new document") { pane.webviewView !== page && toy.heldDocumentCount == 1 }
            try XCTUnwrap(present)(true)
            let fresh = try XCTUnwrap(pane.webviewView)
            toy.releaseDocuments()
            try await wait("the pane starts in the Inbox") { fresh.finished && fresh.selectedRecord == .root }
            try await webviewEqual(fresh.browser, "[window.seed,selectCalls]", "[\"\",[]]")
        }
    }

    func testDisconnectDuringPresentationKeepsTheSeedNotTheBrowser() async throws {
        try await hiddenRecordPage { owner, toy, pane, page, y in
            var present: (@MainActor (Bool) -> Void)?
            page.visualPresentation = { present = $0 }
            owner.sidebar.list.press(y)
            try await wait("the page has answered y") { present != nil }
            owner.testInvalidateKeepingSnapshot()
            XCTAssertTrue(page.isHiddenOrHasHiddenAncestor)
            XCTAssertNil(owner.recordCover)
            try XCTUnwrap(present)(true)
            XCTAssertTrue(page.isHiddenOrHasHiddenAncestor)
            owner.start()
            try await wait("the owner reopens the page") { owner.testSession?.webview(pane.pane) !== page && toy.heldDocumentCount == 1 }
            let fresh = try XCTUnwrap(owner.testSession?.webview(pane.pane))
            toy.releaseDocuments()
            try await wait("the reconnected page starts in y") { fresh.finished && fresh.selectedRecord == .record("y") }
            try await webviewEqual(fresh.browser, "[window.seed,selectCalls]", "[\"y\",[]]")
        }
    }

    func testFailedPresentationReplacesThePageWithThePickedSeed() async throws {
        try await hiddenRecordPage { owner, toy, pane, page, y in
            let session = try XCTUnwrap(owner.testSession)
            page.visualPresentation = { $0(false) }
            owner.sidebar.list.press(y)
            try await wait("one new browser requests the page") { pane.webviewView !== page && toy.heldDocumentCount == 1 }
            let fresh = try XCTUnwrap(pane.webviewView)
            XCTAssertNil(page.superview)
            XCTAssertNil(owner.recordCover)
            XCTAssertEqual(session.recordPick(pane.pane)?.record, "y")
            toy.releaseDocuments()
            try await wait("the replacement starts in y") { fresh.finished && fresh.selectedRecord == .record("y") }
            try await webviewEqual(fresh.browser, "[window.seed,selectCalls]", "[\"y\",[]]")
        }
    }

    func testRecordPicksReachAnUnloadedAndALoadedPage() async throws {
        try await recordPage(initial: "") { owner, toy in
            let list = owner.sidebar.list
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            list.press(x)
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            // The app has the pick, so the document that is released starts in it.
            try await wait("the pick marks x") { list.visualRows.first { $0.focused }?.id == x }
            toy.releaseDocuments()
            try await wait("the record document loaded") { host.visualDocuments == 1 }
            let web = host.browser
            try await webviewEqual(web, "[window.seed,selectCalls]", "[\"x\",[]]")
            try await wait("the load pick ends") { host.selectedRecord == .record("x") }
            _ = try await webviewJS(web, "(window.ko.select('y'),true)")
            try await wait("the sidebar follows the page") { list.visualRows.first { $0.focused }?.pick?.record == "y" }
            list.press(try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id)
            try await webviewUntil(web, "window.selectCalls?.length === 1")
            list.press(try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id)
            try await webviewUntil(web, "window.selectCalls?.length === 2")
            try await webviewEqual(web, "window.selectCalls", "[\"x\",\"x\"]")
        }
    }

    func testRecordPageWithoutAPickKeepsItsLocation() async throws {
        try await recordPage(initial: "x") { owner, toy in
            toy.releaseDocuments()
            let web = try XCTUnwrap(owner.testSession?.activePane?.webviewView?.browser)
            try await wait("the sidebar follows the first report") { owner.sidebar.list.visualRows.first { $0.focused }?.pick?.record == "x" }
            try await webviewEqual(web, "window.selectCalls", "[]")
        }
    }

    func testLoadedRecordCanReturnToRootWithoutAnEchoOfTheStoredPick() async throws {
        try await recordPage(initial: "x") { owner, toy in
            let list = owner.sidebar.list
            let host = try XCTUnwrap(owner.testSession?.activePane?.webviewView)
            let x = try XCTUnwrap(list.visualRows.first { $0.pick?.record == "x" }).id
            let position = try XCTUnwrap(owner.snapshot?.client)
            let root = SidebarRow.ID.pane(position.session, position.pane)
            list.press(x)
            toy.releaseDocuments()
            try await wait("the record document loaded") { host.visualDocuments == 1 }
            _ = try await webviewJS(host.browser, "(window.ko.select(''),true)")
            try await wait("the page shows All topics") { host.selectedRecord == .root && list.visualRows.first { $0.focused }?.id == root }
        }
    }

    private func pageStart() async throws -> PaneView {
        let toy = try WebviewToy(path: directory.appendingPathComponent("page.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let argv = try String(decoding: JSONEncoder().encode([tools.ko, "webview", "serve", "--socket", toy.path]), as: UTF8.self)
        try await start(windows: #"[{"name":"page","tree":{"pane":{"new":{"command":{"type":"page","argv":\#(argv)}}}}}]"#)
        let pane = try XCTUnwrap(terminal?.displayedPanes.first)
        try await wait("page pane loaded") { pane.webviewView?.browser.isLoading == false && pane.webviewView?.browser.url != nil && pane.webviewView?.browser.isHidden == false }
        return pane
    }

    func testFullscreenDockedPageReachesWindowTop() async throws {
        _ = try await pageStart()
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path
        owner.start()
        defer { owner.close() }
        try await wait("owner page loaded") { owner.testSession?.activePane?.webviewView?.browser.isLoading == false }
        let pane = try XCTUnwrap(owner.testSession?.activePane)
        let window = try XCTUnwrap(owner.window)
        owner.sidebar.isCollapsed = false
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        try await wait("page owner key", within: 5) { NSApp.isActive && window.isKeyWindow }
        let entered = expectation(description: "fullscreen entered")
        let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: window, queue: .main) { _ in entered.fulfill() }
        defer { NotificationCenter.default.removeObserver(observer) }
        window.toggleFullScreen(nil)
        await fulfillment(of: [entered], timeout: 5)
        for dark in [false, true] {
            if dark {
                let changed = expectation(description: "dark appearance applied")
                let previous = runtime.onConfigChange
                runtime.onConfigChange = {
                    owner.testSession?.updateColorScheme()
                    owner.testSession?.updateBackground()
                    owner.testSession?.updateWebview()
                    changed.fulfill()
                }
                window.appearance = NSAppearance(named: .darkAqua)
                NSApp.appearance = window.appearance
                await fulfillment(of: [changed], timeout: 5)
                runtime.onConfigChange = previous
            }
            owner.updateAppearance()
            let root = try XCTUnwrap(window.contentView?.superview)
            owner.sidebar.viewDidLayout()
            root.layoutSubtreeIfNeeded()
            let web = try XCTUnwrap(pane.webviewView?.browser)
            for view in [owner.sidebar.content, pane, web] {
                XCTAssertEqual(window.convertToScreen(view.convert(view.bounds, to: nil)).maxY,
                               window.frame.maxY, accuracy: 0.5, "Docked fullscreen \(type(of: view)) must reach the window top")
            }
            let host = try XCTUnwrap(owner.sidebar.sessionTitle.window)
            XCTAssertFalse(host === window, "Full screen must use the separate native toolbar host")
            let left = window.convertToScreen(pane.convert(pane.bounds, to: nil)).minX
            XCTAssertLessThanOrEqual(host.frame.maxX, left + 0.5, "The fullscreen toolbar must not cover the page")
            for trigger in ["toggle", "title", "layout", "native frame reset"] {
                switch trigger {
                case "toggle":
                    owner.sidebar.toggleSidebar(nil)
                    root.layoutSubtreeIfNeeded()
                    owner.sidebar.toggleSidebar(nil)
                case "title": owner.sidebar.updateSessionTitle("A longer fullscreen session title", hostLabel: nil)
                case "layout": host.contentView?.needsLayout = true
                default:
                    var frame = host.frame
                    frame.size.width = window.frame.maxX - frame.minX
                    host.setFrame(frame, display: true)
                    XCTAssertLessThanOrEqual(host.frame.maxX, left + 0.5, "The resize observer must correct the toolbar before layout")
                }
                await mainQueueFence()
                XCTAssertLessThanOrEqual(host.frame.maxX, left + 0.5, "Toolbar must stay beside the page after \(trigger)")
            }
            let overlay = NSImageView(frame: web.frame)
            overlay.image = try await WebviewCapture.page(web)
            overlay.imageScaling = .scaleAxesIndependently
            web.superview?.addSubview(overlay)
            defer { overlay.removeFromSuperview() }
            let image = familyImage(of: root, hosts: host === window ? [] : [host])
            let bitmap = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(image.tiffRepresentation)))
            let scale = CGFloat(bitmap.pixelsHigh) / root.bounds.height
            let x = bitmap.pixelsWide - Int(50 * scale)
            let top = try XCTUnwrap(bitmap.colorAt(x: x, y: Int(10 * scale))?.usingColorSpace(.sRGB))
            let paper = try XCTUnwrap(bitmap.colorAt(x: x, y: Int(100 * scale))?.usingColorSpace(.sRGB))
            for (actual, expected) in zip([top.redComponent, top.greenComponent, top.blueComponent], [paper.redComponent, paper.greenComponent, paper.blueComponent]) {
                XCTAssertEqual(actual, expected, accuracy: 2 / 255, "The region above the page must be paper after the native toolbar frame reset")
            }
        }
        let exited = expectation(description: "fullscreen exited")
        let exitObserver = NotificationCenter.default.addObserver(forName: NSWindow.didExitFullScreenNotification, object: window, queue: .main) { _ in exited.fulfill() }
        defer { NotificationCenter.default.removeObserver(exitObserver) }
        window.toggleFullScreen(nil)
        await fulfillment(of: [exited], timeout: 5)
    }

    private func koaStyle() throws -> String {
        let html = try String(contentsOf: checkoutRoot.appendingPathComponent("build/koa/share/koa/index.html"), encoding: .utf8)
        let start = try XCTUnwrap(html.range(of: "<style>")).upperBound
        let end = try XCTUnwrap(html.range(of: "</style>", range: start..<html.endIndex)).lowerBound
        return String(html[start..<end])
    }

    func testKoaHeadMeetsTheSidebarStrip() async throws {
        _ = try await pageStart()
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path
        owner.start()
        defer { owner.close() }
        try await wait("owner page loaded") { owner.testSession?.activePane?.webviewView?.browser.isLoading == false }
        let pane = try XCTUnwrap(owner.testSession?.activePane)
        owner.testBanner.isHidden = true
        owner.window.setContentSize(NSSize(width: 1240, height: 240))
        owner.sidebar.isCollapsed = false
        owner.window.makeKeyAndOrderFront(nil)
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        owner.sidebar.viewDidLayout()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        let html = try String(contentsOf: checkoutRoot.appendingPathComponent("koa/page/page.html"), encoding: .utf8)
        let css = try koaStyle()
        let topics = #"<div class="ko-topics-line" data-topic-colour="2"><span class="ko-topics-line-name">Release 0.32</span></div><div class="ko-topics"><div class="ko-row ko-topic ko-topic-all" data-topic-colour="new"><span class="ko-topic-name">All topics</span><span class="ko-topic-mark"><span class="ko-count">2</span></span></div><div class="ko-topic-rail"><div><div class="ko-row ko-topic" data-topic-colour="0"><span class="ko-topic-name">Stop the server only without clients</span><span class="ko-topic-mark"><span class="ko-topic-mark-rest">Nov 14</span></span></div></div><div><div class="ko-row ko-topic ko-topic-current" data-topic-colour="2" aria-current="true"><span class="ko-topic-name">Release 0.32</span><span class="ko-topic-mark"><span class="ko-topic-mark-rest"><span class="ko-count">1</span></span></span></div></div></div></div>"#
        let document = html.replacingOccurrences(of: "<!-- style -->", with: "<style>\(css)</style>")
            .replacingOccurrences(of: #"<aside id="topics" hidden></aside>"#, with: #"<aside id="topics" data-form="wide">"# + topics + "</aside>")
        let encoded = String(decoding: try JSONEncoder().encode(document), as: UTF8.self)
        _ = try await webviewJS(web, "(()=>{document.open();document.write(\(encoded));document.close();for(const [k,v] of Object.entries(ko.theme))document.documentElement.style.setProperty(k,v);return true})()")
        let geometry = try await webviewJS(web, "(()=>{const line=document.querySelector('.ko-topics-line').getBoundingClientRect();return line.top+' '+line.height})()")
        XCTAssertEqual(geometry, #""0 40""#)
        XCTAssertEqual(owner.window.convertToScreen(pane.convert(pane.bounds, to: nil)).maxY, owner.window.frame.maxY, accuracy: 0.5, "The page must reach the window top")
        let overlay = NSImageView(frame: web.frame)
        overlay.image = try await WebviewCapture.page(web)
        overlay.imageScaling = .scaleAxesIndependently
        web.superview?.addSubview(overlay)
        defer { overlay.removeFromSuperview() }
        root.layoutSubtreeIfNeeded()
        checkSnapshot { verifySnapshot(of: familyImage(of: root, hosts: []), as: .pixels, named: "light", record: $0) }
    }

    func testPagePaneFocusKeysAndFontWithoutTerminal() async throws {
        let pane = try await pageStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        XCTAssertNil(pane.surface)
        XCTAssertNil(pane.koView)
        XCTAssertTrue(window.makeFirstResponder(pane.inputResponder))
        XCTAssertTrue(window.firstResponder === web)
        XCTAssertTrue(pane.webviewFocused)
        _ = try await webviewJS(web, "(()=>{document.body.tabIndex=0;document.body.focus();window.interruptKeys=0;document.addEventListener('keydown',e=>{if(e.ctrlKey&&e.key==='c')window.interruptKeys++});return true})()")
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: .control, timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, characters: "\u{03}", charactersIgnoringModifiers: "c", isARepeat: false, keyCode: 8))
            window.sendEvent(event)
        }
        try await webviewUntil(web, "window.interruptKeys === 1")
        XCTAssertEqual(pane.visualKeyEvents, 0)
        XCTAssertEqual(pane.visualKeyUps, 0)
        XCTAssertNil(pane.webviewInterruptKey)
        XCTAssertTrue(pane.visualSent.isEmpty)
        let before = pane.font
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "=", charactersIgnoringModifiers: "=", isARepeat: false, keyCode: 24))
        XCTAssertTrue(window.performKeyEquivalent(with: event))
        XCTAssertEqual(pane.font, before + 1)
        try await webviewUntil(web, "parseFloat(ko.theme['--ko-font-size']) === \(CGFloat(pane.font) * CGFloat(runtime.values.webview.fontScale))")
        XCTAssertNil(pane.surface)
    }

    func testLoadedPageKeepsContentUntilServingLossSpinner() async throws {
        let pane = try await pageStart()
        let view = try XCTUnwrap(pane.webviewView)
        let web = view.browser
        let placeholder = try XCTUnwrap(view.subviews.compactMap { $0 as? PagePlaceholder }.first)
        let spinner = try XCTUnwrap(placeholder.subviews.compactMap { $0 as? NSProgressIndicator }.first)
        XCTAssertTrue(window.makeFirstResponder(pane.inputResponder))
        _ = try await webviewJS(web, "window.retainedDemo = 'unchanged'")
        let started = ProcessInfo.processInfo.systemUptime
        view.update(path: "/", serving: false)
        XCTAssertFalse(web.isHidden, "A loaded page stays visible during the 400 ms grace")
        XCTAssertEqual(web.alphaValue, 1)
        XCTAssertTrue(placeholder.isHidden)
        XCTAssertTrue(window.firstResponder === web)
        try await webviewEqual(web, "window.retainedDemo === 'unchanged'", "true")
        try await wait("kept page gives way to the spinner", within: 2) { web.isHidden }
        XCTAssertGreaterThanOrEqual(ProcessInfo.processInfo.systemUptime - started, 0.4)
        XCTAssertFalse(placeholder.isHidden)
        XCTAssertFalse(spinner.isHidden, "The grace ends with a spinner, not another blank stage")
        XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSTextField }.allSatisfy(\.isHidden))
        var documents = view.visualDocuments
        view.update(path: "/", serving: true)
        try await wait("new page replaces the spinner") { view.visualDocuments > documents && !web.isHidden }
        try await webviewEqual(web, "typeof window.retainedDemo === 'undefined'", "true")
        XCTAssertTrue(placeholder.isHidden)
        XCTAssertEqual(web.alphaValue, 1)
        XCTAssertTrue(window.firstResponder === web)
        documents = view.visualDocuments
        view.update(path: "/", serving: false)
        view.update(path: "/", serving: true)
        XCTAssertFalse(web.isHidden, "A quick restart replaces the kept page without a blank stage")
        try await wait("quick restart replaces the kept page") { view.visualDocuments > documents && !web.isHidden }
        XCTAssertTrue(placeholder.isHidden)
    }

    func testPagePaneLightAndDark() async throws {
        let pane = try await pageStart()
        try await split(Int(pane.pane.number), .h)
        let other = try XCTUnwrap(terminal?.displayedPanes.first { $0.pane != pane.pane })
        let web = try XCTUnwrap(pane.webviewView?.browser)
        for dark in [false, true] {
            if dark { try await darken() }
            try client?.select(KO_SELECT_PANE, pane.pane)
            window.makeFirstResponder(pane.inputResponder)
            try await presented()
            try await wait("page has focused paper") { !pane.shiftedBackground }
            let focused = String(decoding: try JSONEncoder().encode(WebviewTheme.data(pane).theme["--ko-bg"]), as: UTF8.self)
            try await webviewUntil(web, "ko.theme['--ko-bg'] === \(focused)")
            _ = try await webviewSnapshot(pane, dark ? "focused.dark" : "focused.light")
            try client?.select(KO_SELECT_PANE, other.pane)
            window.makeFirstResponder(other.inputResponder)
            try await presented()
            try await wait("other pane gives the page unfocused paper") { pane.shiftedBackground }
            let unfocused = String(decoding: try JSONEncoder().encode(WebviewTheme.data(pane).theme["--ko-bg"]), as: UTF8.self)
            XCTAssertNotEqual(focused, unfocused)
            try await webviewUntil(web, "ko.theme['--ko-bg'] === \(unfocused)")
            XCTAssertTrue(PaneView.owner(window.firstResponder) === other)
            _ = try await webviewSnapshot(pane, dark ? "unfocused.dark" : "unfocused.light")
        }
    }

    private func pageFloat() async throws -> PaneView {
        let tiled = try await pageStart()
        let client = try XCTUnwrap(client)
        let model = try client.model()
        let row = try XCTUnwrap(model.pane(tiled.pane))
        let sessionID = try XCTUnwrap(model.layout.layout.locate(tiled.pane)?.session.id)
        session.floatTitle = { [weak self] pane, _ in self?.koModel?.pane(pane)?.label ?? "" }
        let report = #"printf '%s' '{"type":"set","id":"","state":"idle","title":"Page float"}' | "$1" api -X POST --input - "/panes/$KO_PANE/status" >/dev/null; shift; exec "$@""#
        let argv = ["/bin/sh", "-c", report, "page-float", tools.ko] + row.command
        let edit = try client.edit(.addFloat(.init(cols: 40, new: .init(command: .page(.init(argv: argv))), rows: 12, session: sessionID, x: 8, y: 4)))
        let id = try XCTUnwrap(edit.target.flatMap { if case .pane(let value) = $0 { value.pane } else { nil } })
        try await wait("floating page loaded") { self.session.pane(id)?.webviewView?.browser.isHidden == false && self.session.pane(id)?.webviewView?.browser.isLoading == false }
        let pane = try XCTUnwrap(session.pane(id)), host = try XCTUnwrap(pane.webviewView)
        let float = try XCTUnwrap(pane.window as? FloatWindow)
        try await wait("floating page status title") { float.title == "Page float" }
        _ = try await webviewJS(host.browser, "(()=>{document.querySelector('.card').style.border='none';document.querySelector('h1').textContent='Page float';document.querySelector('p').textContent='A page pane in its own floating window.';return true})()")
        XCTAssertNil(pane.surface)
        XCTAssertNil(pane.koView)
        return pane
    }

    func testPageFloatUsesStatusTitleAndEffectivePaper() async throws {
        let pane = try await pageFloat()
        let float = try XCTUnwrap(pane.window as? FloatWindow)
        for dark in [false, true] {
            if dark { try await darken() }
            let backing = try XCTUnwrap(float.content.subviews.compactMap { $0 as? NSBox }.first)
            XCTAssertEqual(backing.fillColor, pane.paperColor)
            XCTAssertEqual(pane.layer?.backgroundColor, pane.paperColor.cgColor)
            XCTAssertEqual(pane.paperColor.isDark, dark)
            XCTAssertEqual(float.title, "Page float")
            let root = float.content
            let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: root.bounds))
            root.cacheDisplay(in: root.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / root.bounds.width
            for point in [NSPoint(x: backing.frame.minX + 30, y: backing.frame.minY + 8), NSPoint(x: backing.frame.minX + 2, y: backing.frame.midY)] {
                let color = try XCTUnwrap(bitmap.colorAt(x: Int(point.x * scale), y: Int(point.y * scale))?.usingColorSpace(.sRGB))
                XCTAssertEqual(color.alphaComponent, 1, accuracy: 1 / 255)
            }
        }
    }

    func testPagePlaceholderStatesLightAndDark() async throws {
        let testName = #function
        func nativeSnapshot(_ name: String, render: () throws -> Void = {}) async throws {
            try await presented()
            let root = try XCTUnwrap(terminal)
            try render()
            root.layoutSubtreeIfNeeded()
            CATransaction.flush()
            let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: root.bounds))
            root.cacheDisplay(in: root.bounds, to: bitmap)
            let image = NSImage(cgImage: try XCTUnwrap(bitmap.cgImage), size: root.bounds.size)
            checkSnapshot { verifySnapshot(of: image, as: .pixels, named: name, record: $0, testName: testName) }
            checkSnapshot { verifySnapshot(of: root.visualLayout, as: .lines, named: name, record: $0, testName: testName) }
        }
        let config = directory.appendingPathComponent("page-states.yaml")
        let enabled = "app: {webview: {enabled: true}}\n"
        try enabled.write(to: config, atomically: true, encoding: .utf8)
        let toy = try WebviewToy(path: directory.appendingPathComponent("page-states.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let argv = try String(decoding: JSONEncoder().encode([tools.ko, "webview", "serve", "--socket", toy.path]), as: UTF8.self)
        try await start(configFile: config.path, windows: #"[{"name":"page","tree":{"pane":{"new":{"fixed_title":"konfigure","command":{"type":"page","argv":\#(argv)}}}}}]"#)
        let pane = try XCTUnwrap(terminal?.displayedPanes.first)
        try await wait("page bridge serves") {
            guard case .page(let value)? = self.koModel?.pane(pane.pane)?.surface else { return false }
            return value.serving
        }
        for dark in [false, true] {
            if dark { try await darken() }
            let suffix = dark ? "dark" : "light"
            let host = try XCTUnwrap(pane.webviewView)
            let placeholder = try XCTUnwrap(host.subviews.compactMap { $0 as? PagePlaceholder }.first)
            let spinner = try XCTUnwrap(placeholder.subviews.compactMap { $0 as? NSProgressIndicator }.first)
            try await nativeSnapshot("blank." + suffix) {
                host.visualWaitForDocument()
                XCTAssertTrue(spinner.isHidden)
                XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSTextField }.allSatisfy(\.isHidden))
            }
            try await wait("real document deadline shows the spinner") { !placeholder.isHiddenOrHasHiddenAncestor && !spinner.isHidden }
            try await nativeSnapshot("spinner." + suffix) {
                XCTAssertFalse(placeholder.isHiddenOrHasHiddenAncestor)
                XCTAssertFalse(spinner.isHidden)
            }
            host.browser.load(URLRequest(url: try XCTUnwrap(URL(string: "ko://\(pane.pane)/unavailable"))))
            try await wait("failed navigation shows Reload") {
                !placeholder.isHiddenOrHasHiddenAncestor && placeholder.subviews.compactMap { $0 as? NSButton }.contains { !$0.isHidden && $0.title == "Reload" }
            }
            try await nativeSnapshot("load-failure." + suffix) {
                XCTAssertFalse(placeholder.isHiddenOrHasHiddenAncestor)
                XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSTextField }.contains { !$0.isHidden && $0.stringValue == "The page did not load." })
                XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSButton }.contains { !$0.isHidden && $0.title == "Reload" })
            }
            try "app: {webview: {enabled: false}}\n".write(to: config, atomically: true, encoding: .utf8)
            try await wait("pages disabled placeholder") { !self.runtime.values.webview.enabled && pane.webviewView == nil && pane.chromeViews.contains { $0 is PagePlaceholder } }
            try await nativeSnapshot("pages-off." + suffix)
            try enabled.write(to: config, atomically: true, encoding: .utf8)
            try await wait("pages enabled again") { self.runtime.values.webview.enabled && pane.webviewView != nil }
        }
    }

    func testKoaDocumentDoesNotScroll() async throws {
        let pane = try await webviewStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        let html = try String(contentsOf: checkoutRoot.appendingPathComponent("koa/page/page.html"), encoding: .utf8)
        let css = try koaStyle()
        let document = html.replacingOccurrences(of: "<!-- style -->", with: "<style>\(css)</style>")
        let encoded = String(decoding: try JSONEncoder().encode(document), as: UTF8.self)
        _ = try await webviewJS(web, """
        (()=>{
          document.open();document.write(\(encoded));document.close();
          document.querySelector('#items').innerHTML='<div class="prose">'+ '<p>Transcript line</p>'.repeat(200)+'</div>';
          return true;
        })()
        """)
        try await webviewUntil(web, "getComputedStyle(document.querySelector('#scroll')).position === 'absolute'")
        let geometry = try await webviewJS(web, """
        (()=>{
          document.body.style.height=(innerHeight+120)+'px';
          const root=document.scrollingElement,scroll=document.querySelector('#scroll');
          scroll.scrollTop=100;
          return {documentOverflows:root.scrollHeight>innerHeight,overflow:getComputedStyle(document.documentElement).overflowY,transcriptScrolls:scroll.scrollTop>0};
        })()
        """)
        let result = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(geometry.utf8)) as? [String: Any])
        XCTAssertEqual(result["documentOverflows"] as? Bool, true, geometry)
        XCTAssertTrue(["hidden", "clip"].contains(result["overflow"] as? String ?? ""), geometry)
        XCTAssertEqual(result["transcriptScrolls"] as? Bool, true, geometry)
    }

    func testWebviewFontBinding() async throws {
        let pane = try await webviewStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        window.makeFirstResponder(pane.inputResponder)
        XCTAssertTrue(pane.webviewFocused)
        let before = pane.font
        let steps: [(String, UInt16, NSEvent.ModifierFlags, Float)] = [
            ("=", 24, .command, before + 1),
            ("+", 24, [.command, .shift], before + 2),
            ("-", 27, .command, before + 1),
            ("0", 29, .command, before),
        ]
        for (characters, code, mods, expected) in steps {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: mods, timestamp: 0,
                windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
            XCTAssertTrue(window.performKeyEquivalent(with: event))
            try await wait("webview font \(characters)") { pane.font == expected }
            XCTAssertEqual(pane.font, expected)
            XCTAssertTrue(terminal?.displayedPanes.allSatisfy { $0.font == expected } == true)
            try await webviewUntil(web, "parseFloat(ko.theme['--ko-font-size']) === \(expected)")
        }
    }

    func testWebviewLinks() async throws {
        _ = try await webviewStart()
        var opened: [URL] = []
        let owner = privateOwner(host: .local, runtime: runtime, start: false, openBrowser: { opened.append($0) })
        owner.connection.testServerDir = directory.path; owner.start()
        defer { owner.close() }
        try await wait("link owner page") { owner.testSession?.activePane?.webviewView?.browser.isLoading == false && owner.testSession?.activePane?.webviewView?.browser.url != nil }
        let pane = try XCTUnwrap(owner.testSession?.activePane), view = try XCTUnwrap(pane.webviewView), web = view.browser
        let click: (String, String, Bool) async throws -> Void = { href, target, real in
            let rect = try await self.webviewJS(web, "(()=>{document.body.innerHTML='<a style=\"display:block;padding:20px\" href=\"\(href)\" target=\"\(target)\">link</a>';const r=document.querySelector('a').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()")
            let coordinates = try JSONDecoder().decode([Double].self, from: Data(rect.utf8))
            if real {
                let point = web.convert(NSPoint(x: coordinates[0], y: web.isFlipped ? coordinates[1] : web.bounds.height - coordinates[1]), to: nil)
                for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                    let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                    if type == .leftMouseDown { web.mouseDown(with: event) } else { web.mouseUp(with: event) }
                }
            } else {
                _ = try await self.webviewJS(web, "(()=>{document.querySelector('a').click();return true})()")
            }
        }
        var rejected = view.visualRejectedNavigations
        try await click("https://example.com/a", "", true)
        try await wait("same-frame link policy") { view.visualRejectedNavigations > rejected }
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.com/a"])
        rejected = view.visualRejectedNavigations
        try await click("https://example.com/b", "_blank", true)
        try await wait("new-window link policy") { view.visualRejectedNavigations > rejected }
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.com/a", "https://example.com/b"])
        rejected = view.visualRejectedNavigations
        try await click("https://example.com/script", "", false)
        try await wait("script link policy") { view.visualRejectedNavigations > rejected }
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.com/a", "https://example.com/b"])
        rejected = view.visualRejectedNavigations
        try await click("mailto:test@example.com", "", true)
        try await wait("mail link policy") { view.visualRejectedNavigations > rejected }
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.com/a", "https://example.com/b"])
        try await click("javascript:void(0)", "", true)
        _ = try await webviewJS(web, "true")
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.com/a", "https://example.com/b"])
    }

    func testWebviewFocusPane() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        _ = try await webviewStart(toy: toy)
        let other = directory.appendingPathComponent("other.json")
        try Data(#"{"command":{"type":"shell","command":"exec cat"}}"#.utf8).write(to: other)
        let target = try JSONDecoder().decode(Snapshot.Position.self, from: Data(try await ko(["api", "-X", "POST", "--input", other.path, "/panes"], dir: directory.path).utf8))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path; owner.start()
        defer { owner.close() }
        try await wait("focus owner page") { owner.testSession?.activePane?.webviewView?.browser.isLoading == false && owner.projection.placements[target.pane] != nil }
        let pane = try XCTUnwrap(owner.testSession?.activePane), view = try XCTUnwrap(pane.webviewView), web = view.browser
        let key = PreviewTestWindow(contentRect: NSRect(x: -10000, y: -10000, width: 600, height: 400), styleMask: [.borderless], backing: .buffered, defer: false)
        key.isReleasedWhenClosed = false; key.delegate = owner; key.contentView = view; key.responder = web
        defer { key.key = false; key.contentView = nil; key.close() }
        var focused: [Snapshot.Position] = []
        view.visualFocus = { focused.append($0) }
        try await webviewEqual(web, "typeof window.ko.focus", "\"function\"")
        _ = try await webviewJS(web, "(()=>{ko.focus('\(target.pane)');return true})()")
        key.key = true
        _ = try await webviewJS(web, """
        (()=>{
          webkit.messageHandlers.koFocus.postMessage({document:'wrong',pane:'\(target.pane)'});
          ko.focus('pane_9999');ko.focus('not a pane');
          ko.focus('\(target.pane)','not a record');ko.focus('\(target.pane)','a'.repeat(129));
          ko.focus('\(target.pane)');
          return true;
        })()
        """)
        try await wait("one focus") { !focused.isEmpty }
        _ = try await webviewJS(web, "true")
        XCTAssertEqual(focused, [target])
        key.responder = nil
        _ = try await webviewJS(web, "(()=>{ko.focus('\(target.pane)');return true})()")
        _ = try await webviewJS(web, "true")
        key.responder = web
        _ = try await webviewJS(web, "(()=>{ko.focus('\(target.pane)');return true})()")
        try await wait("focus after the unfocused page") { !focused.isEmpty && focused.count >= 2 }
        _ = try await webviewJS(web, "true")
        XCTAssertEqual(focused, [target, target], "a page that is not the first responder asks for nothing")
        view.visualFocus = nil
        _ = try await webviewJS(web, "(()=>{ko.focus('\(target.pane)');return true})()")
        try await wait("focus selects the pane") { owner.snapshot?.client.pane == target.pane }
        let next = "pane_\((Int(target.pane.description.dropFirst(5)) ?? 0) + 1)"
        _ = try await webviewJS(web, "(()=>{ko.focus('\(next)');return true})()")
        let late = try JSONDecoder().decode(Snapshot.Position.self, from: Data(try await ko(["api", "-X", "POST", "--input", other.path, "/panes"], dir: directory.path).utf8))
        XCTAssertEqual(late.pane.description, next)
        try await wait("focus waits for a pane that appears") { owner.snapshot?.client.pane == late.pane }
        func picked(_ pane: PaneID) -> String? {
            guard let instance = owner.snapshot?.serverInstance else { return nil }
            return owner.shownRecords(.init(place: owner.connection.id, instance: instance, session: target.session))[pane]?.id
        }
        _ = try await webviewJS(web, "(()=>{ko.focus('\(target.pane)','topic/0f082ddd');return true})()")
        try await wait("focus picks the record") { owner.snapshot?.client.pane == target.pane && picked(target.pane) == "topic/0f082ddd" }
        let after = "pane_\((Int(late.pane.description.dropFirst(5)) ?? 0) + 1)"
        _ = try await webviewJS(web, "(()=>{ko.focus('\(after)','topic/1');return true})()")
        let last = try JSONDecoder().decode(Snapshot.Position.self, from: Data(try await ko(["api", "-X", "POST", "--input", other.path, "/panes"], dir: directory.path).utf8))
        XCTAssertEqual(last.pane.description, after)
        try await wait("a pending focus keeps its record") { owner.snapshot?.client.pane == last.pane && picked(last.pane) == "topic/1" }
    }

    func testWebviewNativePreview() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        _ = try await webviewStart(toy: toy)
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path; owner.start()
        defer { owner.close(); ImagePreview.shared.close() }
        try await wait("preview owner page") { owner.testSession?.activePane?.webviewView?.browser.isLoading == false && owner.testSession?.activePane?.webviewView?.browser.url != nil }
        let pane = try XCTUnwrap(owner.testSession?.activePane), view = try XCTUnwrap(pane.webviewView), web = view.browser
        let key = PreviewTestWindow(contentRect: NSRect(x: -10000, y: -10000, width: 600, height: 400), styleMask: [.borderless], backing: .buffered, defer: false)
        key.isReleasedWhenClosed = false; key.delegate = owner; key.contentView = view; key.responder = web
        defer { key.key = false; key.contentView = nil; key.close() }
        view.visualPreviewLimit = 8
        var prepared = 0
        view.visualPreview = { source in Task { if await ImagePreview.shared.prepare(source) { prepared += 1 } } }
        try await webviewEqual(web, "typeof window.ko.preview", "\"function\"")
        _ = try await webviewJS(web, "(()=>{window.ko.preview('/images/nonkey');return true})()")
        key.key = true
        XCTAssertTrue(key.isKeyWindow)
        XCTAssertTrue(view.window === key)
        XCTAssertTrue(key.firstResponder === web, String(describing: key.firstResponder))
        _ = try await webviewJS(web, """
        (()=>{
          webkit.messageHandlers.koPreview.postMessage({document:'wrong',url:location.origin+'/images/generation'});
          ko.preview('ko://other/images/foreign');
          ko.preview('/files/held');ko.preview('/images/second');
          return true;
        })()
        """)
        try await wait("one held preview") { toy.previews.contains("/files/held") }
        toy.releasePreviews()
        try await wait("preview file prepared") { prepared == 1 }
        XCTAssertEqual(toy.previews, ["/files/held"])
        let panel = try XCTUnwrap(QLPreviewPanel.shared())
        let item = try XCTUnwrap(ImagePreview.shared.previewPanel(panel, previewItemAt: 0)), url = try XCTUnwrap(item.previewItemURL)
        XCTAssertEqual(url.lastPathComponent, "source.swift")
        XCTAssertEqual(url.deletingLastPathComponent().deletingLastPathComponent().path, ImagePreview.directory.path)
        XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: url.deletingLastPathComponent().path)[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        XCTAssertEqual(try Data(contentsOf: url), Data("preview".utf8))
        XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        ImagePreview.shared.close(); XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        for path in ["/images/big", "/images/missing"] {
            let notices = owner.notices.testTransients.entries.count
            _ = try await webviewJS(web, "(()=>{ko.preview('\(path)');return true})()")
            try await wait("preview failure notice") { owner.notices.testTransients.entries.count > notices }
            XCTAssertEqual(prepared, 1); XCTAssertFalse(ImagePreview.shared.ready)
            for entry in owner.notices.testTransients.entries { XCTAssertEqual(entry.title, "Kido could not preview the file"); if path.hasSuffix("big") { XCTAssertEqual(entry.detail, "The file is over 64 MB") }; owner.notices.dismiss(entry.id) }
        }
        _ = try await webviewJS(web, "(()=>{ko.preview('/attachments/held');return true})()")
        try await wait("preview waiting at navigation") { toy.previews.contains("/attachments/held") }
        let documents = view.visualDocuments
        web.reload()
        try await wait("new preview document") { view.visualDocuments > documents }
        toy.releasePreviews()
        _ = try await webviewJS(web, "(()=>{ko.preview('/images/after');return true})()")
        try await wait("new document preview") { prepared == 2 }
        XCTAssertEqual(prepared, 2)
        _ = web.load(URLRequest(url: try XCTUnwrap(URL(string: "ko://\(pane.pane)/held"))))
        try await wait("provisional preview navigation") { toy.heldDocumentCount == 1 }
        _ = try await webviewJS(web, "(()=>{ko.preview('/images/provisional');return true})()")
        let heldDocuments = view.visualDocuments
        toy.releaseDocuments()
        try await wait("held navigation committed") { view.visualDocuments > heldDocuments }
        _ = try await webviewJS(web, "(()=>{ko.preview('/images/committed');return true})()")
        try await wait("committed document preview") { prepared == 3 }
        XCTAssertFalse(toy.previews.contains("/images/provisional"))
    }

    func testWebviewFileDragReachesWebKit() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        _ = try await webviewStart(toy: toy)
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path
        addTeardownBlock { @MainActor in owner.close() }
        owner.start()
        try await wait("local owner page loaded") { owner.testSession?.activePane?.webviewView?.browser.isLoading == false && owner.testSession?.activePane?.webviewView?.browser.url != nil }
        let pane = try XCTUnwrap(owner.testSession?.activePane)
        let web = try XCTUnwrap(pane.webviewView?.browser)
        let file = directory.appendingPathComponent("file.txt"), folder = directory.appendingPathComponent("folder", isDirectory: true)
        try "file bytes".write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let board = NSPasteboard.withUniqueName()
        board.writeObjects([file as NSURL, folder as NSURL])
        owner.window.contentView?.layoutSubtreeIfNeeded()
        let content = try XCTUnwrap(owner.window.contentView)
        let point = content.convert(NSPoint(x: pane.bounds.midX, y: pane.bounds.midY), from: pane)
        var hit = content.hitTest(point)
        while let view = hit, !view.registeredDraggedTypes.contains(where: { board.types?.contains($0) == true }) { hit = view.superview }
        let destination = try XCTUnwrap(hit)
        XCTAssertTrue(destination === web, "A file drag reaches WKWebView, not \(type(of: destination))")
    }

    func testWebviewControlCKeyLayouts() throws {
        let cases: [(String, UInt16, NSEvent.ModifierFlags, Bool)] = [
            ("c", 8, .control, true), ("c", 34, .control, true),
            ("с", 8, .control, true), ("j", 8, .control, false),
            ("c", 8, [.control, .shift], false), ("c", 8, .command, false),
            ("c", 8, [.control, .option], false),
        ]
        for (characters, code, modifiers, expected) in cases {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0,
                windowNumber: 0, context: nil, characters: "\u{03}", charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
            XCTAssertEqual(PaneView.isWebviewInterrupt(event), expected, "\(characters) code=\(code) modifiers=\(modifiers)")
        }
    }

    func testWebviewControlCInterruptsOnlyWhenUnhandled() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let marker = directory.appendingPathComponent("interrupted")
        try await start(pane: "trap 'printf interrupted > \(SSH.quote(marker.path))' INT; '\(tools.ko)' webview enter; tail -f /dev/null | '\(tools.ko)' webview serve --socket '\(toy.path)' & stty isig -echo; printf '\\033]2;raw-ready\\007'; while :; do read line; done")
        let pane = try XCTUnwrap(terminal?.displayedPanes.first)
        try await wait("webview loaded") { pane.webviewView?.browser.isLoading == false && pane.webviewView?.browser.url != nil }
        let web = try XCTUnwrap(pane.webviewView?.browser)
        window.makeFirstResponder(pane.inputResponder)
        _ = try await webviewJS(web, "(()=>{document.body.tabIndex=0;document.body.focus();window.blockInterrupt=true;window.interruptKeys=0;document.addEventListener('keydown',e=>{if(e.ctrlKey&&e.key==='c'){window.interruptKeys++;if(window.blockInterrupt)e.preventDefault()}});return true})()")
        for blocked in [true, false] {
            let keys = pane.visualKeyEvents, releases = pane.visualKeyUps
            _ = try await webviewJS(web, "window.blockInterrupt=\(blocked)")
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                let event = try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: .control, timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber, context: nil, characters: "\u{03}", charactersIgnoringModifiers: "c", isARepeat: false, keyCode: 8))
                window.sendEvent(event)
            }
            try await webviewUntil(web, "window.interruptKeys === \(blocked ? 1 : 2)")
            if blocked {
                try await settle()
                XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path), "A page can consume Control-C")
                XCTAssertEqual(pane.visualKeyEvents, keys)
                XCTAssertEqual(pane.visualKeyUps, releases)
            } else {
                try await wait("unhandled Control-C reaches Ghostty") { pane.visualKeyEvents > keys }
                XCTAssertEqual(pane.visualKeyEvents, keys + 1, "One press reaches Ghostty once")
                try await wait("matching Control-C release reaches Ghostty") { pane.visualKeyUps == releases + 1 }
                try await wait("unhandled Control-C interrupts the program") { FileManager.default.fileExists(atPath: marker.path) }
                XCTAssertEqual(try String(contentsOf: marker, encoding: .utf8), "interrupted")
            }
        }
    }

    func testWebviewLeaveRestoresNativeInput() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let ttyFile = directory.appendingPathComponent("page-tty")
        try await start(pane: "tty > \(SSH.quote(ttyFile.path)); tail -f /dev/null | '\(tools.ko)' webview serve --socket '\(toy.path)' & " + rawScript)
        let pane = try XCTUnwrap(terminal?.displayedPanes.first)
        let fill = String(repeating: String(repeating: "M", count: 160) + "\r\n", count: 60)
        try await emit(pane, "\u{1b}[41m" + fill + "\u{1b}]7502;a=enter\u{7}")
        try await wait("webview loaded") { pane.webviewView?.browser.isLoading == false && pane.webviewView?.browser.url != nil }
        let web = try XCTUnwrap(pane.webviewView?.browser)
        XCTAssertEqual(web.configuration.writingToolsBehavior, .none)
        try await webviewUntil(web, "document.querySelector('input') !== null")
        window.makeFirstResponder(pane.inputResponder)
        _ = try await webviewJS(web, "(()=>{const editor=document.createElement('textarea');document.body.append(editor);editor.focus();return true})()")
        let selector = NSSelectorFromString("allowsWritingToolsAffordance")
        // Call WebKit's getter to confirm the same editor state triggers https://bugs.webkit.org/show_bug.cgi?id=327446
        let inherited = unsafeBitCast(try XCTUnwrap(class_getMethodImplementation(WKWebView.self, selector)),
                                     to: (@convention(c) (AnyObject, Selector) -> Bool).self)
        try await wait("WebKit allows the writing tools affordance for the focused textarea", within: 5) { inherited(web, selector) }
        XCTAssertEqual(web.value(forKey: "allowsWritingToolsAffordance") as? Bool, false)
        var written = Data()
        pane.visualInput = { written.append($0) }
        _ = try await webviewJS(web, "(()=>{document.querySelector('textarea').blur();document.body.tabIndex=0;document.body.focus();return true})()")
        let dropped = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "x", charactersIgnoringModifiers: "x", isARepeat: false, keyCode: 7))
        window.sendEvent(dropped)
        _ = try await webviewJS(web, "true")
        XCTAssertEqual(written, Data(), "Unhandled text must not reach the pty")
        pane.visualInput = nil
        let surface = try XCTUnwrap(pane.surface)
        let oldSize = ghostty_surface_size(surface)
        window.setContentSize(NSSize(width: 810, height: 610))
        try await wait("hidden terminal resized") { ghostty_surface_size(surface).columns != oldSize.columns && ghostty_surface_size(surface).rows != oldSize.rows }
        let tty = try String(contentsOf: ttyFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        let ttySize = try await Child.run("/bin/stty", ["-f", tty, "size"])
        let grid = ghostty_surface_size(try XCTUnwrap(pane.surface))
        XCTAssertEqual(ttySize.status, 0, ttySize.err)
        XCTAssertEqual(ttySize.out.trimmingCharacters(in: .whitespacesAndNewlines), "\(grid.rows) \(grid.columns)")
        try await settle()
        try await emit(pane, "LIVE-WHILE-PAGE")
        XCTAssertTrue(surfaceText(pane).contains("LIVE-WHILE-PAGE"))
        let bitmap = try XCTUnwrap(pane.bitmapImageRepForCachingDisplay(in: pane.bounds))
        pane.cacheDisplay(in: pane.bounds, to: bitmap)
        let paper = try XCTUnwrap(pane.paperColor.usingColorSpace(.sRGB))
        for (x, y) in [(0, bitmap.pixelsHigh / 2), (bitmap.pixelsWide - 1, bitmap.pixelsHigh / 2), (bitmap.pixelsWide / 2, 0), (bitmap.pixelsWide / 2, bitmap.pixelsHigh - 1)] {
            let pixel = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
            XCTAssertEqual(pixel.redComponent, paper.redComponent, accuracy: 0.02)
            XCTAssertEqual(pixel.greenComponent, paper.greenComponent, accuracy: 0.02)
            XCTAssertEqual(pixel.blueComponent, paper.blueComponent, accuracy: 0.02)
        }
        try await emit(pane, "\u{1b}]7502;a=leave\u{7}")
        try await wait("webview left") { pane.webviewView == nil }
        XCTAssertTrue(window.firstResponder === pane, "Leaving a page restores the terminal first responder")
        try await presented()
        let visible = try XCTUnwrap(pane.bitmapImageRepForCachingDisplay(in: pane.bounds))
        pane.cacheDisplay(in: pane.bounds, to: visible)
        let restored = try XCTUnwrap(visible.colorAt(x: visible.pixelsWide / 2, y: visible.pixelsHigh / 2)?.usingColorSpace(.sRGB))
        XCTAssertGreaterThan(restored.redComponent - restored.greenComponent, 0.2, "Leaving the page shows the live terminal")
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "z", charactersIgnoringModifiers: "z", isARepeat: false, keyCode: 6))
        window.sendEvent(event)
        try await koUntil(directory.path, "/panes/\(pane.pane)/screen", contains: "z")
    }

    func testWebviewChromeEdges() async throws {
        let pane = try await webviewStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        _ = try await webviewJS(web, "(()=>{document.body.innerHTML='';document.body.style.background='#ffffff';return true})()")
        try await split(1, .h)
        try await split(1, .v)
        try await wait("both split axes") { self.terminal?.displayedPanes.count == 3 }
        try client?.select(KO_SELECT_PANE, pane.pane)
        try await wait("webview selected") { self.terminal?.active == pane.pane }
        window.makeFirstResponder(pane.inputResponder)
        for dark in [false, true] {
            if dark {
                XCTAssertTrue(OwnerWindow.focusedPane === pane, "webview owns focus before the appearance change: \(String(describing: window.firstResponder))")
                try await darken()
            }
            terminal?.updateFocusTreatment()
            XCTAssertTrue(OwnerWindow.focusedPane === pane, "webview owns focus: \(String(describing: window.firstResponder))")
            let host = try XCTUnwrap(pane.webviewView)
            let chrome = try XCTUnwrap(host.superview as? PaneChrome)
            XCTAssertEqual(host.frame, chrome.bounds)
            XCTAssertEqual(host.browser.frame, host.bounds)
            let image = try await webviewSnapshot(pane, dark ? "dark" : "light").page
            for (x, y) in [(image.pixelsWide / 2, 0), (image.pixelsWide / 2, image.pixelsHigh - 1), (0, image.pixelsHigh / 2), (image.pixelsWide - 1, image.pixelsHigh / 2)] {
                let color = try XCTUnwrap(image.colorAt(x: x, y: y))
                for component in [color.redComponent, color.greenComponent, color.blueComponent] {
                    XCTAssertEqual(component, 1, accuracy: 0.02, "page reaches the chrome edge at \(x),\(y)")
                }
            }
            chrome.runtimeMark = .unavailable(.init(name: "buildbox", source: .config), routed: true)
            pane.needsLayout = true
            pane.layoutSubtreeIfNeeded()
            let striped = try await webviewSnapshot(pane, dark ? "stripe-dark" : "stripe-light").chrome
            let mark = try XCTUnwrap(chrome.runtimeMark)
            let stripe = try XCTUnwrap(Chrome.runtimeStripe(Chrome.runtimeTint(mark, dark: dark), focused: true).usingColorSpace(.sRGB))
            let pixel = try XCTUnwrap(striped.colorAt(x: striped.pixelsWide / 2, y: 1))
            for (actual, expected) in zip([pixel.redComponent, pixel.greenComponent, pixel.blueComponent], [stripe.redComponent, stripe.greenComponent, stripe.blueComponent]) {
                XCTAssertEqual(actual, expected, accuracy: 0.02, "runtime stripe stays outside the page")
            }
            chrome.runtimeMark = nil
            pane.needsLayout = true
            pane.layoutSubtreeIfNeeded()
        }
    }

    func testWebviewFocusPaper() async throws {
        let pane = try await webviewStart()
        let view = try XCTUnwrap(pane.webviewView)
        let web = view.browser
        _ = try await webviewJS(web, "(()=>{document.body.innerHTML='<div id=foreground style=\"position:fixed;left:20px;top:20px;width:40px;height:40px;background:var(--ko-fg)\"></div><div id=hard style=\"position:fixed;left:80px;top:20px;width:40px;height:40px;background:#123456\"></div>';return true})()")
        try await split(1, .h)
        try await wait("paper split") { self.terminal?.displayedPanes.count == 2 }
        try client?.select(KO_SELECT_PANE, pane.pane)
        try await wait("paper selected") { self.terminal?.active == pane.pane }
        window.contentView?.layoutSubtreeIfNeeded()
        for dark in [false, true] {
            if dark { try await darken() }
            window.makeFirstResponder(pane.inputResponder)
            terminal?.updateFocusTreatment()
            let before = try await webviewJS(web, "[ko.theme['--ko-fg'],ko.theme['--ko-cursor'],ko.theme['--ko-color-1'],getComputedStyle(document.querySelector('#hard')).backgroundColor]")
            let documents = view.visualDocuments
            let frame = view.frame
            for (name, focused) in [("focused", true), ("unfocused", false), ("refocused", true), ("not-key", false)] {
                window.makeFirstResponder(focused ? pane.inputResponder : window)
                session.sidebarFocused = { name == "unfocused" }
                if name == "not-key" {
                    NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: window)
                    await mainQueueFence()
                }
                terminal?.updateFocusTreatment()
                XCTAssertEqual(view.frame, frame, "focus does not resize the page")
                let expected = try XCTUnwrap(pane.paperColor.usingColorSpace(.sRGB))
                let rgb = "rgb(\(Int(expected.redComponent * 255)),\(Int(expected.greenComponent * 255)),\(Int(expected.blueComponent * 255)))"
                try await webviewEqual(web, "ko.theme['--ko-bg']", "\"\(rgb)\"")
                try await webviewUntil(web, "getComputedStyle(document.body).backgroundColor==='\(rgb.replacingOccurrences(of: ",", with: ", "))'")
                let underPage = try XCTUnwrap(web.underPageBackgroundColor?.usingColorSpace(.sRGB))
                for (actual, value) in zip([underPage.redComponent, underPage.greenComponent, underPage.blueComponent], [expected.redComponent, expected.greenComponent, expected.blueComponent]) {
                    XCTAssertEqual(actual, value, accuracy: 1.0 / 255, "WebKit backing follows pane paper")
                }
                let after = try await webviewJS(web, "[ko.theme['--ko-fg'],ko.theme['--ko-cursor'],ko.theme['--ko-color-1'],getComputedStyle(document.querySelector('#hard')).backgroundColor]")
                XCTAssertEqual(after, before)
                XCTAssertEqual(view.visualDocuments, documents)
                window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
                window.orderBack(nil)
                defer { window.orderOut(nil) }
                _ = try await webviewJS(web, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
                let baseline = ["refocused": "focused", "not-key": "unfocused"][name] ?? name
                let captured = try await webviewSnapshot(pane, "\(baseline)-\(dark ? "dark" : "light")", afterCapture: { self.window.orderOut(nil) })
                let image = captured.chrome
                let color = try XCTUnwrap(image.colorAt(x: image.pixelsWide / 2, y: image.pixelsHigh / 2))
                for (actual, value) in zip([color.redComponent, color.greenComponent, color.blueComponent], [expected.redComponent, expected.greenComponent, expected.blueComponent]) {
                    XCTAssertEqual(actual, value, accuracy: 0.01, "webview paper follows pane focus")
                }
                let foreground = try XCTUnwrap(runtime.foreground.usingColorSpace(.sRGB))
                for (x, swatch, label) in [(40.0, foreground, "foreground swatch"),
                                           (100.0, NSColor(srgbRed: 18.0 / 255, green: 52.0 / 255, blue: 86.0 / 255, alpha: 1), "hard-coded swatch")] {
                    let pageScale = CGFloat(captured.page.pixelsWide) / web.bounds.width
                    let pixel = try XCTUnwrap(captured.page.colorAt(x: Int(x * pageScale), y: Int(40 * pageScale)))
                    for (actual, value) in zip([pixel.redComponent, pixel.greenComponent, pixel.blueComponent], [swatch.redComponent, swatch.greenComponent, swatch.blueComponent]) {
                        XCTAssertEqual(actual, value, accuracy: 0.01, label)
                    }
                }
            }
            NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
        }
    }

    func testWebviewReshownAtNewSizeStaysCovered() async throws {
        let pane = try await webviewStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        XCTAssertEqual(web.alphaValue, 1, "first load is not covered")
        try await split(1, .h)
        try await wait("reshow split") { self.terminal?.displayedPanes.count == 2 }
        try await wait("split laid out") { web.frame.size == pane.webviewView?.bounds.size }
        var lifted: Bool?
        pane.webviewView?.visualUncovered = { lifted = $0 }
        let same = try XCTUnwrap(terminal)
        let settled = web.frame.size
        same.isHidden = true
        same.isHidden = false
        window.contentView?.layoutSubtreeIfNeeded()
        if web.frame.size == settled { XCTAssertEqual(web.alphaValue, 1, "a reshow at the same size is not covered") }
        else { try await wait("late layout settled") { lifted != nil }; lifted = nil }
        let wide = pane.bounds.width
        window.setContentSize(NSSize(width: window.contentView!.bounds.width + 80, height: window.contentView!.bounds.height))
        try await wait("live resize") { pane.bounds.width != wide }
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertEqual(web.alphaValue, 1, "a live resize while visible is not covered")
        XCTAssertNil(lifted)
        let hidden = try XCTUnwrap(terminal)
        let before = pane.bounds.width
        hidden.isHidden = true
        let content = window.contentView!.bounds
        window.setContentSize(NSSize(width: content.width - 120, height: content.height))
        try await wait("pane resized while hidden") { pane.bounds.width != before }
        hidden.isHidden = false
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertEqual(web.alphaValue, 0, "covered at the reshow layout")
        try await wait("cover lifted") { lifted != nil }
        XCTAssertEqual(lifted, true, "the page signal lifted the cover, not the timeout")
    }

    func testWebviewUnpaintedPaper() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let config = directory.appendingPathComponent("unpainted.yaml")
        try "app: {webview: {keep_hidden: 4}}\n".write(to: config, atomically: true, encoding: .utf8)
        try await start(configFile: config.path, pane: "'\(tools.ko)' webview enter --path /held; exec '\(tools.ko)' webview serve --socket '\(toy.path)'")
        let pane = try XCTUnwrap(terminal?.displayedPanes.first)
        try await wait("held first document") { toy.heldDocumentCount == 1 }
        try await split(1, .h)
        try await wait("unpainted split") { self.terminal?.displayedPanes.count == 2 }
        try client?.select(KO_SELECT_PANE, pane.pane)
        try await wait("unpainted pane selected") { self.terminal?.active == pane.pane }
        for keep in [4, 0] {
            if keep == 0 {
                runtime.onConfigChange = { [weak self] in self?.session.updateColorScheme(); self?.session.updateBackground(); self?.session.updateWebview() }
                try "app: {webview: {keep_hidden: 0}}\n".write(to: config, atomically: true, encoding: .utf8)
                try await wait("release hidden pages configured") { self.runtime.values.webview.keepHidden == 0 }
                try await darken(.aqua)
            }
            for dark in [false, true] {
                if dark { try await darken() }
                for shifted in [false, true] {
                    session.sidebarFocused = { shifted }
                    window.makeFirstResponder(shifted ? window : pane.inputResponder)
                    terminal?.updateFocusTreatment()
                    for exposure in ["first", "reshown"] {
                        if exposure == "reshown" {
                            let previous = try XCTUnwrap(pane.webviewView)
                            try await toggleZoom(2)
                            try await wait("page hidden") { pane.isHiddenOrHasHiddenAncestor }
                            session.updateWebview()
                            await mainQueueFence()
                            if keep == 0 { XCTAssertNil(pane.webviewView) }
                            else { XCTAssertTrue(pane.webviewView === previous) }
                            let requests = toy.heldDocumentCount
                            try await toggleZoom(2)
                            try await wait("page visible again") { !pane.isHiddenOrHasHiddenAncestor && pane.webviewView != nil }
                            if keep == 0 { try await wait("replacement document held") { toy.heldDocumentCount > requests } }
                            try client?.select(KO_SELECT_PANE, pane.pane)
                            try await wait("reshown page selected") { self.terminal?.active == pane.pane }
                            window.makeFirstResponder(shifted ? window : pane.inputResponder)
                            terminal?.updateFocusTreatment()
                        }
                        let view = try XCTUnwrap(pane.webviewView)
                        XCTAssertTrue(view.browser.isLoading)
                        XCTAssertEqual(view.browser.value(forKey: "drawsBackground") as? Bool, false)
                        window.contentView?.layoutSubtreeIfNeeded()
                        view.browser.needsDisplay = true
                        view.browser.displayIfNeeded()
                        let name = "keep-\(keep)-\(dark ? "dark" : "light")-\(shifted ? "shifted" : "focused")-\(exposure)"
                        let baseline = "\(dark ? "dark" : "light")-\(shifted ? "shifted" : "focused")"
                        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                        view.cacheDisplay(in: view.bounds, to: bitmap)
                        let image = try XCTUnwrap(bitmap.converting(to: .sRGB, renderingIntent: .default))
                        let captured = NSImage(size: view.bounds.size)
                        captured.addRepresentation(image)
                        checkSnapshot { verifySnapshot(of: captured, as: .pixels, named: baseline, record: $0) }
                        let pixel = try XCTUnwrap(image.colorAt(x: image.pixelsWide / 2, y: image.pixelsHigh / 2))
                        let paper = try XCTUnwrap(pane.paperColor.usingColorSpace(.sRGB))
                        for (actual, expected) in zip([pixel.redComponent, pixel.greenComponent, pixel.blueComponent], [paper.redComponent, paper.greenComponent, paper.blueComponent]) {
                            XCTAssertEqual(actual, expected, accuracy: 1.0 / 255, "unpainted page shows pane paper: \(name)")
                        }
                    }
                }
            }
        }
        let web = try XCTUnwrap(pane.webviewView?.browser)
        toy.releaseDocuments()
        try await wait("released page loaded") { !web.isLoading && web.url != nil }
        try await webviewEqual(web, "Promise.all([window.echo,window.sandbox]).then(()=>true)", "true")
    }

    func testRetainedWebviewPanesCountTowardSurfaceBudget() async throws {
        let terminals = Array(repeating: koPane(rawScript), count: 31).joined(separator: ",")
        let (owner, slot, _, child) = try await webviewChildSlot(keepHidden: 4,
            extraWindows: #",{"name":"budget","tree":{"split":"h","children":[\#(terminals)]}}"#)
        let session = try XCTUnwrap(owner.testSession)
        let other = try XCTUnwrap(owner.testModel?.layout.layout.windows.first { $0.name == "budget" }?.id)
        try owner.testClient?.select(KO_SELECT_PANE, child)
        try await wait("the parent window stays retained under the child window") {
            session.activePane?.pane == child && slot.retainedPanes.count == 1 && session.visualHotSurfaces == 2
        }
        XCTAssertEqual(slot.displayedPanes.count, 1)
        XCTAssertEqual(session.visualHotSurfaces, 2)
        try owner.testClient?.select(KO_SELECT_WINDOW, other)
        owner.showWindow(other)
        try await wait("the budget window is hot beside the retained one") { session.visualHotSurfaces == 33 }
        try await wait("retained window evicted over budget") { slot.retainedPanes.isEmpty }
        XCTAssertFalse(slot.hot)
        XCTAssertEqual(session.visualHotSurfaces, 32, "the oldest window goes first and the next fits the budget")
    }

    func testClosingLastFloatInHiddenWindowRestoresParent() async throws {
        let (owner, slot, parent, child) = try await webviewChildSlot(keepHidden: 0, extraWindows: #",{"name":"other","tree":\#(koPane("sleep 600"))}"#)
        let session = try XCTUnwrap(owner.testSession)
        let parentView = try XCTUnwrap(slot.displayedPanes.first { $0.pane == parent })
        let originalPage = try XCTUnwrap(parentView.webviewView)
        let model = try XCTUnwrap(owner.testModel)
        let other = try XCTUnwrap(model.layout.layout.windows.first { $0.name == "other" })
        let otherPane = try XCTUnwrap(other.panes.first)
        let home = try XCTUnwrap(slot.windowID)
        let revision = model.layout.revision
        let document = #"{"revision":\#(revision),"layout":{"sessions":[{"id":"session_1","name":"main","windows":[{"id":"\#(home)","name":"parent","tree":{"pane":"\#(parent)"}},{"id":"\#(other.id)","name":"other","tree":{"pane":"\#(otherPane)"}}],"floats":[{"pane":"\#(child)","border":true,"x":3,"y":2,"cols":30,"rows":8}]}]}}"#
        try await ko(layoutPut(document, dir: directory.path), dir: directory.path)
        try await wait("child floats") { session.floatLayer(of: child)?.hasFloats == true }
        try owner.testClient?.select(KO_SELECT_PANE, otherPane)
        try await wait("parent window hidden and page released") { slot.isHidden && parentView.webviewView == nil }
        try await ko(["api", "-X", "DELETE", "/panes/\(child)"], dir: directory.path)
        try await wait("last float removed") { session.pane(child) == nil }
        try owner.testClient?.select(KO_SELECT_PANE, parent)
        try await wait("parent window shown") { !slot.isHidden }
        XCTAssertTrue(slot.displayedPanes.contains { $0.pane == parent }, "showing the window restores tiled membership")
        let restored = try XCTUnwrap(slot.displayedPanes.first { $0.pane == parent })
        XCTAssertFalse(restored.isHiddenOrHasHiddenAncestor, "showing the window restores the parent")
        XCTAssertEqual(slot.visualChromes.first { $0.pane == parent }?.isHidden, false)
        try await wait("parent page recreated") { restored.webviewView?.browser.isLoading == false && restored.webviewView?.browser.url != nil }
        XCTAssertFalse(restored.webviewView === originalPage)
        await mainQueueFence()
        XCTAssertEqual(session.activePane?.pane, parent)
        XCTAssertEqual(owner.testModel?.selection.pane, parent)
    }

    func testKeyNotificationDuringWindowSwitchDoesNotSelectStalePane() async throws {
        let leaf = koPane("sleep 600")
        let floating = #"{"pane":{"new":{"parent":"pane_2","close":"on_exit","command":{"type":"argv","argv":["/bin/sleep","600"]}}},"x":3,"y":2,"cols":30,"rows":8}"#
        try await start(windows: #"[{"name":"home","tree":{"split":"h","children":[\#(leaf),\#(leaf)]}}]"#)
        let revision = try XCTUnwrap(koModel?.layout.revision)
        let draft = #"{"revision":\#(revision),"layout":{"sessions":[{"id":"session_1","name":"main","windows":[{"id":"window_1","name":"home","tree":{"split":"h","children":[{"pane":"pane_1"},{"pane":"pane_2"}]}}],"floats":[\#(floating)]}]}}"#
        try await ko(layoutPut(draft, dir: directory.path), dir: directory.path)
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path
        addTeardownBlock { @MainActor in owner.close() }
        owner.start()
        try await wait("owner has float") { owner.testSession?.pane(PaneID(number: 3))?.window is FloatWindow }
        let session = try XCTUnwrap(owner.testSession)
        let stale = try XCTUnwrap(session.pane(PaneID(number: 1)))
        let target = stale.pane
        let host = try XCTUnwrap(session.pane(PaneID(number: 3))?.window as? FloatWindow)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        defer { owner.window.orderOut(nil); NSApp.setActivationPolicy(policy) }
        owner.window.makeKeyAndOrderFront(nil)
        owner.window.makeFirstResponder(stale)
        await mainQueueFence()
        try await wait("main pane setup selected") { NSApp.keyWindow === owner.window && owner.testModel?.selection.pane == stale.pane }
        try XCTUnwrap(owner.testClient).select(KO_SELECT_PANE, PaneID(number: 3))
        try await wait("float selected") { owner.testModel?.selection.pane == PaneID(number: 3) }
        host.makeKeyAndOrderFront(nil)
        host.makeFirstResponder(session.pane(PaneID(number: 3)))
        try await wait("float is key") { NSApp.keyWindow === host }
        XCTAssertTrue(PaneView.owner(owner.window.firstResponder) === stale)
        var updates: [Bool] = []
        let observer = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: owner.window, queue: nil) { _ in
            MainActor.assumeIsolated { updates.append(session.updating) }
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        var echoes: [PaneID] = []
        let select = session.selectPane
        session.selectPane = { echoes.append($0); select($0) }
        defer { session.selectPane = select }
        try await ko(["api", "-X", "DELETE", "/panes/pane_3"], dir: directory.path)
        try await wait("main window became key") { !updates.isEmpty }
        XCTAssertTrue(updates.contains(true), "AppKit must deliver the key notification during reconciliation: \(updates)")
        guard updates.contains(true) else { return }
        XCTAssertFalse(echoes.contains(stale.pane), "a key notification during reconciliation must not select the stale responder")
        try await wait("target selected and focused") {
            owner.testModel?.selection.pane == target && PaneView.owner(owner.window.firstResponder)?.pane == target
        }
        XCTAssertEqual(owner.testModel?.selection.pane, target)
        XCTAssertEqual(PaneView.owner(owner.window.firstResponder)?.pane, target)
    }

    func testWebviewChildSlotFrames() async throws {
        try await webviewChildSlotFrames(keepHidden: 4)
    }

    func testWebviewChildSlotReleasedFrames() async throws {
        try await webviewChildSlotFrames(keepHidden: 0)
    }

    private func webviewChildSlot(keepHidden: Int, extraWindows: String = "") async throws -> (WindowOwner, WindowView, PaneID, PaneID) {
        let config = directory.appendingPathComponent("slot.yaml")
        try "app: {webview: {keep_hidden: \(keepHidden)}}\n".write(to: config, atomically: true, encoding: .utf8)
        let toy = try WebviewToy(path: directory.appendingPathComponent("slot.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        func command(_ color: String) -> String {
            "printf '\\033[41m'; i=0; while [ $i -lt 60 ]; do printf 'TERMINAL-BEHIND-PAGE %080d\\r\\n' 0; i=$((i+1)); done; '\(tools.ko)' webview enter --path '/?solid=\(color)'; exec '\(tools.ko)' webview serve --socket '\(toy.path)'"
        }
        try await start(configFile: config.path, windows: #"[{"name":"parent","tree":\#(koPane(command("126a42")))}\#(extraWindows)]"#)
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = directory.path
        addTeardownBlock { @MainActor in owner.close() }
        owner.start()
        try await wait("parent page loaded") {
            guard let web = owner.testSession?.activePane?.webviewView?.browser else { return false }
            return !web.isLoading && web.url != nil
        }
        let session = try XCTUnwrap(owner.testSession)
        let parent = try XCTUnwrap(session.activePane?.pane)
        let slot = try XCTUnwrap(session.windows.values.first { !$0.isHidden })
        let request = directory.appendingPathComponent("child.json")
        try JSONSerialization.data(withJSONObject: [
            "session": "session_1", "parent": parent.description, "close": "on_exit",
            "command": ["type": "argv", "argv": ["/bin/sh", "-c", command("234b91")]]
        ]).write(to: request)
        try await ko(["api", "-X", "POST", "--input", request.path, "/panes"], dir: directory.path)
        try await wait("child page serving") {
            owner.testModel?.panes.contains { row in
                switch row.surface {
                case .terminal(let terminal): return row.parent == parent && terminal.webview?.page != nil && terminal.webview?.serving == true
                case .page: XCTFail("Expected a terminal pane"); return false
                }
            } == true
        }
        let child = try XCTUnwrap(owner.testModel?.panes.first { $0.parent == parent }?.id)
        return (owner, slot, parent, child)
    }

    private func webviewChildSlotFrames(keepHidden: Int) async throws {
        let (owner, slot, parent, child) = try await webviewChildSlot(keepHidden: keepHidden)
        let session = try XCTUnwrap(owner.testSession)
        let parentWeb = try XCTUnwrap(session.activePane?.webviewView?.browser)
        weak var parentView = session.activePane
        var captures = 0
        func capture(_ view: WindowView) throws {
            guard let pane = view.displayedPanes.first, [parent, child].contains(pane.pane) else { return }
            view.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            let image = try XCTUnwrap(bitmap.converting(to: .sRGB, renderingIntent: .default))
            let paper = try XCTUnwrap(pane.paperColor.usingColorSpace(.sRGB))
            let bytes: [CGFloat] = pane.pane == parent ? [18, 106, 66] : [35, 75, 145]
            let page = bytes.map { $0 / 255 }
            let allowed = pane.pane == parent && keepHidden > 0 ? [page] : [[paper.redComponent, paper.greenComponent, paper.blueComponent], page]
            let captured = NSImage(size: view.bounds.size)
            captured.addRepresentation(image)
            let attachment = XCTAttachment(image: captured)
            attachment.name = "slot-frame-\(captures)-\(pane.pane)"
            attachment.lifetime = .keepAlways
            add(attachment)
            pixels: for y in stride(from: image.pixelsHigh / 4, to: image.pixelsHigh * 3 / 4, by: 19) {
                for x in stride(from: image.pixelsWide / 4, to: image.pixelsWide * 3 / 4, by: 19) {
                    let pixel = try XCTUnwrap(image.colorAt(x: x, y: y))
                    let rgb = [pixel.redComponent, pixel.greenComponent, pixel.blueComponent]
                    if !allowed.contains(where: { zip(rgb, $0).allSatisfy { abs($0 - $1) < 0.03 } }) {
                        XCTFail("slot frame \(captures) pane \(pane.pane) pixel \(x),\(y): \(rgb)")
                        break pixels
                    }
                }
            }
            if pane.pane == parent {
                XCTAssertEqual(pane.webviewView?.browser === parentWeb, keepHidden > 0, "return must obey the hidden page budget")
            }
            XCTAssertTrue(pane.visualTerminalHidden, "slot frame \(captures) exposes the terminal layer for \(pane.pane)")
            captures += 1
        }
        session.visualReconciled = { view in
            do { try capture(view) } catch { XCTFail("slot capture: \(error)") }
        }
        defer { session.visualReconciled = { _ in } }
        weak var childView: PaneView?
        for target in [child, parent] {
            try owner.testClient?.select(KO_SELECT_PANE, target)
            try await wait("slot switches to \(target)") { session.activePane?.pane == target }
            if target == child && keepHidden == 0 {
                try await wait("the hidden parent's page is released") { parentView?.webviewView == nil }
            }
            let pane = try XCTUnwrap(session.activePane)
            if target == child { childView = pane }
            try await wait("slot page loaded") { pane.webviewView?.browser.isLoading == false && pane.webviewView?.browser.url != nil }
            let web = try XCTUnwrap(pane.webviewView?.browser)
            let color = target == parent ? "rgb(18, 106, 66)" : "rgb(35, 75, 145)"
            try await webviewUntil(web, "getComputedStyle(document.body).backgroundColor==='\(color)'")
            XCTAssertTrue(surfaceText(pane).contains("TERMINAL-BEHIND-PAGE"))
            for _ in 0..<3 {
                try capture(try XCTUnwrap(session.windows.values.first { !$0.isHidden }))
                await mainQueueFence()
            }
        }
        XCTAssertGreaterThanOrEqual(captures, 7)
        if keepHidden > 0 {
            XCTAssertNotNil(childView)
            try await ko(["api", "-X", "DELETE", "/panes/\(child)"], dir: directory.path)
            try await wait("removed displaced pane leaves hierarchy") { childView?.superview == nil }
            try await wait("removed displaced pane deallocates") { childView == nil }
        }
    }

    func testWebviewReloadMenu() async throws {
        let pane = try await webviewStart()
        let view = try XCTUnwrap(pane.webviewView)
        let menu = try XCTUnwrap(NSApp.mainMenu)
        func items(_ menu: NSMenu) -> [NSMenuItem] {
            menu.items.flatMap { [$0] + ($0.submenu.map(items) ?? []) }
        }
        let entries = items(menu)
        let reload = try XCTUnwrap(entries.first { $0.title == "Reload Page" })
        XCTAssertEqual(reload.keyEquivalent, "r")
        XCTAssertEqual(reload.keyEquivalentModifierMask, .command)
        XCTAssertEqual(entries.filter { $0.keyEquivalent.lowercased() == "r" && $0.keyEquivalentModifierMask == .command }.count, 1)
        window.makeFirstResponder(pane.inputResponder)
        XCTAssertTrue(pane.validateMenuItem(reload))
        let documents = view.visualDocuments
        XCTAssertTrue(pane.tryToPerform(try XCTUnwrap(reload.action), with: reload))
        try await wait("menu reloads the page") { view.visualDocuments > documents }
        try await split(1, .h)
        try await wait("terminal for reload validation") { self.terminal?.displayedPanes.count == 2 }
        let terminalPane = try XCTUnwrap(terminal?.displayedPanes.first { $0 !== pane })
        window.makeFirstResponder(terminalPane)
        XCTAssertFalse(terminalPane.validateMenuItem(reload))
    }

    func testWebviewPendingFetchLimit() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        let pane = try await webviewStart(toy: toy)
        let web = try XCTUnwrap(pane.webviewView?.browser)
        _ = try await webviewJS(web, "(()=>{window.pendingAbort=new AbortController();window.limitResults=[];window.limitRequests=Array.from({length:71},(_,id)=>fetch('/slot/'+id,{signal:id===6?pendingAbort.signal:undefined}).then(r=>r.text()).then(v=>limitResults.push(v),e=>limitResults.push('error:'+id)));return true})()")
        try await wait("six active requests") { toy.acceptedSlots.count == 6 }
        try await webviewEqual(web, "Promise.race([limitRequests[70].then(()=>limitResults.includes('error:70')),new Promise(resolve=>setTimeout(()=>resolve(false),3000))])", "true")
        _ = try await webviewJS(web, "(()=>{pendingAbort.abort();return true})()")
        toy.releaseSlot(0)
        try await wait("cancelled waiter skipped") { toy.acceptedSlots.count == 7 }
        let accepted = toy.acceptedSlots
        XCTAssertEqual(accepted.prefix(6).sorted(), Array(0..<6))
        XCTAssertEqual(accepted.last, 7)
        XCTAssertEqual(accepted.count, 7)
        for id in 1..<70 where id != 6 { toy.releaseSlot(id) }
        _ = try await webviewJS(web, "Promise.all(limitRequests).then(()=>true)")
        XCTAssertEqual(toy.acceptedSlots.sorted(), Array(0..<70).filter { $0 != 6 })
    }

    func testWebviewSocketPendingLimit() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        let pane = try await webviewStart(toy: toy)
        let web = try XCTUnwrap(pane.webviewView?.browser)
        for bytes in [0, 65536] {
            let before = toy.messageCount
            let result = try await webviewJS(web, """
            new Promise(resolve=>{
              const socket=new WebSocket('/burst');let errors=0,closes=0,release;
              const blob=new Blob([new Uint8Array(\(bytes))]);
              blob.arrayBuffer=()=>new Promise(done=>{release=()=>done(new ArrayBuffer(\(bytes)))});
              socket.onerror=()=>errors++;
              socket.onclose=e=>{closes++;release();setTimeout(()=>resolve([errors,closes,e.code,e.wasClean,socket.readyState]),0)};
              socket.onopen=()=>{socket.send(blob);for(let i=0;i<\(bytes == 0 ? 256 : 16);i++)socket.send(new Uint8Array(\(bytes)))};
              setTimeout(()=>resolve('timeout'),3000);
            })
            """)
            XCTAssertEqual(result, "[1,1,1006,false,3]")
            try await webviewEqual(web, "new Promise(resolve=>{const s=new WebSocket('/sibling');s.onopen=()=>s.send('alive');s.onmessage=e=>{s.close();resolve(e.data)}})", #""alive""#)
            XCTAssertEqual(toy.messageCount, before + 1)
        }
    }

    func testWebviewFetchSlots() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        let pane = try await webviewStart(toy: toy)
        let web = try XCTUnwrap(pane.webviewView?.browser)
        _ = try await webviewJS(web, "fetch('/events').then(response=>{window.slotStream=response;window.slotRequests=Array.from({length:8},(_,id)=>fetch('/slot/'+id).then(response=>response.text()));return true})")
        try await wait("five short requests admitted", within: 5) { toy.acceptedSlots.count == 5 }
        XCTAssertEqual(toy.acceptedSlots.sorted(), Array(0..<5))
        XCTAssertEqual(toy.waitingSlots, 5)
        for id in 0..<3 {
            toy.releaseSlot(id)
            try await wait("the next queued request", within: 5) { toy.acceptedSlots.count == 6 + id }
            let accepted = toy.acceptedSlots
            XCTAssertEqual(accepted.prefix(5).sorted(), Array(0..<5))
            XCTAssertEqual(Array(accepted.dropFirst(5)), Array(5..<(6 + id)))
            XCTAssertEqual(toy.waitingSlots, 5)
        }
        for id in 3..<8 { toy.releaseSlot(id) }
        let result = try await webviewJS(web, "Promise.all(window.slotRequests)")
        XCTAssertEqual(result, #"["0","1","2","3","4","5","6","7"]"#)
        _ = try await webviewJS(web, "window.slotStream.body.cancel().then(()=>true)")
        let view = try XCTUnwrap(pane.webviewView)
        let documents = view.visualDocuments
        try await webviewEqual(web, "fetch('/encoded',{headers:{'Accept-Encoding':'gzip'}}).then(async r=>[r.status,(await r.text()).includes('gzip')])", "[502,true]")
        XCTAssertTrue(toy.encodedRequest.lowercased().contains("accept-encoding: identity\r\n"))
        try await webviewEqual(web, "fetch('/metadata').then(async r=>[r.headers.get('transfer-encoding'),r.headers.get('content-length'),r.headers.get('x-private'),r.headers.get('proxy-custom'),r.headers.get('x-public'),await r.text()])", #"[null,null,null,null,"kept","finite"]"#)
        try await webviewEqual(web, "fetch('/truncated').then(r=>r.text()).then(()=>false,()=>true)", "true")
        XCTAssertEqual(view.visualDocuments, documents)
        try await webviewEqual(web, "window.ready", "true")
    }

    func testWebviewEventSourceScheme() async throws {
        let pane = try await webviewStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        let result = try await webviewJS(web, """
        new Promise(resolve=>{
          const source=new EventSource('/sse');
          const timer=setTimeout(()=>{source.close();resolve('timeout')},5000);
          source.onmessage=event=>{clearTimeout(timer);source.close();resolve(event.data)};
          source.onerror=()=>{clearTimeout(timer);source.close();resolve('error')};
        })
        """)
        XCTAssertEqual(result, #""{\"record\":1}""#)
    }

    func testWebviewFetchStashedChunks() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        let pane = try await webviewStart(toy: toy)
        let web = try XCTUnwrap(pane.webviewView?.browser)
        let view = try XCTUnwrap(pane.webviewView)
        view.visualFeedPath = "/stash"
        let before = view.visualFeedBytes
        let quietMilliseconds = 500
        let first = try await webviewJS(web, """
        (async()=>{
          window.stashReader=(await fetch('/stash')).body.getReader();
          window.stashBytes=(await stashReader.read()).value.byteLength;
          return stashBytes;
        })()
        """)
        XCTAssertEqual(first, "4096")
        toy.writeStash()
        try await wait("second chunk handed") { view.visualFeedBytes == before + 8192 }
        toy.writeStash()
        try await wait("third chunk handed") { view.visualFeedBytes == before + 12288 }
        // WebKit bug 322545; upstream fix 718031552ba1 (319981@main).
        let held = try await webviewJS(web, """
        (async()=>{
          window.stashDone=(async()=>{for(;;){const {value,done}=await stashReader.read();if(done)return;stashBytes+=value.byteLength}})();
          return await Promise.race([stashDone.then(()=>stashBytes),new Promise(resolve=>setTimeout(()=>resolve(stashBytes),\(quietMilliseconds)))]);
        })()
        """)
        XCTAssertEqual(held, "8192")
        toy.finishStash()
        let final = try await webviewJS(web, "stashDone.then(()=>stashBytes)")
        XCTAssertEqual(final, "12288")
    }

    func testWebviewPostBodies() async throws {
        let pane = try await webviewStart()
        let view = try XCTUnwrap(pane.webviewView)
        let result = try await webviewJS(view.browser, """
        (async()=>{
          const payload='stream-body-'.repeat(16384);
          const form=new FormData();form.append('file',new Blob([payload]),'body.txt');
          const bodies=[payload,new TextEncoder().encode(payload),new Blob([payload]),form];
          const results=[];
          for(const body of bodies){
            const request=new Request(new URL('/body',location.href),{method:'POST',body});
            const expected=await request.clone().text();
            const actual=await (await fetch(request)).text();
            results.push(results.length < 2 ? actual===expected : actual==='');
          }
          return results;
        })()
        """)
        // WebKit omits Blob and FormData bodies from WKURLSchemeTask requests.
        XCTAssertEqual(result, "[true,true,true,true]")
    }

    func testWebviewPaneLightAndDark() async throws {
        let pane = try await webviewStart()
        try await webviewSnapshot(pane, "light")
        try await webviewEqual(try XCTUnwrap(pane.webviewView?.browser), "window.ko.theme['--ko-cursor'].toLowerCase()", "\"rgb(170,170,170)\"")
        try await darken()
        pane.webviewView?.updateTheme()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        try await webviewEqual(web, "window.ko.theme['--ko-appearance']", "\"dark\"")
        try await webviewEqual(web, "window.themeEvents>0", "true")
        try await webviewSnapshot(pane, "dark")
    }

    func testWebviewClipboardTrustedEnter() async throws {
        let board = NSPasteboard.general
        let saved = (board.pasteboardItems ?? []).map { item in item.types.compactMap { type in item.data(forType: type).map { (type, $0) } } }
        defer {
            board.clearContents()
            board.writeObjects(saved.map { data in
                let item = NSPasteboardItem()
                for (type, bytes) in data { item.setData(bytes, forType: type) }
                return item
            })
        }
        let pane = try await pageStart()
        let web = try XCTUnwrap(pane.webviewView?.browser)
        XCTAssertTrue(window.makeFirstResponder(pane.inputResponder))
        _ = try await webviewJS(web, """
        (()=>{
          document.body.innerHTML='<input id="copy-pin">';
          document.querySelector('input').focus();
          document.addEventListener('keydown',e=>{
            if(e.key!=='Enter')return;
            window.copyResult={trusted:e.isTrusted,pending:true};
            const write=navigator.clipboard.write([new ClipboardItem({'text/plain':new Promise(resolve=>setTimeout(()=>resolve(new Blob(['koa-deferred-copy'],{type:'text/plain'})),0))})]);
            write.then(()=>{window.copyResult={trusted:e.isTrusted,ok:true}},error=>{window.copyResult={trusted:e.isTrusted,ok:false,error:String(error)}});
          });
          return true;
        })()
        """)
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        window.sendEvent(event)
        try await webviewUntil(web, "window.copyResult && !window.copyResult.pending")
        try await webviewEqual(web, "window.copyResult.trusted", "true")
        try await webviewEqual(web, "window.copyResult.ok", "true")
        XCTAssertEqual(board.string(forType: .string), "koa-deferred-copy")
    }

    func testWebviewSandboxSocketAndFocus() async throws {
        let board = NSPasteboard.general
        let saved = (board.pasteboardItems ?? []).map { item in item.types.compactMap { type in item.data(forType: type).map { (type, $0) } } }
        board.clearContents()
        board.setString("kido-webview-private-" + UUID().uuidString, forType: .string)
        let change = board.changeCount
        defer {
            board.clearContents()
            board.writeObjects(saved.map { data in
                let item = NSPasteboardItem()
                for (type, bytes) in data { item.setData(bytes, forType: type) }
                return item
            })
        }
        let pane = try await webviewStart(gates: true)
        let webview = try XCTUnwrap(pane.webviewView)
        let web = try XCTUnwrap(webview.browser)
        let sandbox = try await webviewJS(web, "window.sandbox")
        let values = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(sandbox.utf8)) as? [String: Bool])
        XCTAssertEqual(values, ["https": true, "otherFetch": true, "popup": true, "otherSocket": true])
        try await webviewEqual(web, "window.httpsPolicy", "\"connect-src\"")
        try await webviewEqual(web, "window.echo", "\"hello:binary:blob\"")
        try await webviewEqual(web, "window.closedSocket", "[3001,\"done\",true]")
        try await webviewEqual(web, "fetch('/').then(r=>r.headers.get('Content-Security-Policy').includes(\"frame-src 'none'\"))", "true")
        let policy = try await webviewJS(web, """
        new Promise(resolve=>{addEventListener('securitypolicyviolation',e=>{if(e.blockedURI.startsWith('ws:'))resolve(e.violatedDirective)},{once:true});try{new window.__koNativeWebSocket('ws://example.invalid/')}catch(e){resolve(e.name)}})
        """)
        XCTAssertEqual(policy, "\"SecurityError\"")
        let secure = try await webviewJS(web, "window.isSecureContext")
        NSLog("webview ko: isSecureContext=%@", secure)
        let capabilities = try await webviewJS(web, "({clipboard:typeof navigator.clipboard,media:typeof navigator.mediaDevices,geolocation:typeof navigator.geolocation,notification:typeof Notification,serviceWorker:typeof navigator.serviceWorker})")
        NSLog("webview ko: capabilities=%@", capabilities)
        try await webviewEqual(web, "window.initialActivation", "false")
        try await webviewEqual(web, "window.clipboardRead", "{\"denied\":true,\"text\":null}")
        try await webviewEqual(web, "window.clipboardItemsRead", "{\"denied\":true,\"count\":0}")
        try await webviewEqual(web, "window.clipboardWrite", "true")
        let notification = try await webviewJS(web, "window.notificationPermission")
        XCTAssertNotEqual(notification, "\"granted\"")
        NSLog("webview ko: Notification permission=%@", notification)
        try await webviewEqual(web, "window.workerDenied", "true")
        XCTAssertEqual(board.changeCount, change)
        try await webviewEqual(web, "typeof navigator.mediaDevices", "\"undefined\"")
        try await webviewEqual(web, "window.mediaDenied", "true")
        window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        try await webviewEqual(web, "window.geoDenied", "1")

        let point = webview.convert(NSPoint(x: 40, y: 40), to: nil)
        let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [], timestamp: 0,
                                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        var selected = false
        pane.onSelect = { selected = true }
        _ = pane.visualEventMonitor?(click)
        XCTAssertTrue(selected)
        XCTAssertTrue(pane.webviewFocused)
        XCTAssertTrue(PaneView.owner(window.firstResponder) === pane)
        let copyItem = NSMenuItem(title: "Copy Mode", action: #selector(PaneView.toggleCopyMode(_:)), keyEquivalent: "c")
        XCTAssertFalse(pane.validateMenuItem(copyItem))
        _ = try await webviewJS(web, "(()=>{document.querySelector('input').focus();return true})()")
        for (characters, code) in [("x", UInt16(7)), ("\u{1b}", UInt16(53))] {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                                     windowNumber: window.windowNumber, context: nil, characters: characters,
                                                     charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
            window.sendEvent(event)
        }
        try await webviewEqual(web, "document.querySelector('input').value", "\"x\"")
        try await webviewEqual(web, "window.keys.includes('Escape')", "true")
        let found = expectation(description: "webview find")
        webview.find("terminal") { XCTAssertTrue($0); found.fulfill() }
        await fulfillment(of: [found], timeout: 5)
        let oldMenu = NSApp.mainMenu
        defer { NSApp.mainMenu = oldMenu }
        let app = try XCTUnwrap(NSApp.delegate as? AppDelegate)
        let realMenu = try XCTUnwrap(oldMenu)
        NSApp.mainMenu = realMenu
        func entry(_ menu: NSMenu, action: Selector) -> NSMenuItem? {
            for item in menu.items {
                if item.action == action { return item }
                if let submenu = item.submenu, let found = entry(submenu, action: action) { return found }
            }
            return nil
        }

        let findItem = try XCTUnwrap(entry(realMenu, action: #selector(PaneView.showFind(_:))))
        let findTarget = findItem.target
        defer { findItem.target = findTarget }
        findItem.target = pane
        XCTAssertTrue(window.performKeyEquivalent(with: try command(window, "f", 3)))
        let find = try XCTUnwrap(pane.find)
        let editor = try XCTUnwrap(find.field.currentEditor() as? NSTextView)
        editor.insertText("terminal", replacementRange: NSRange(location: NSNotFound, length: 0))
        try await wait("WebKit match in pane find bar") { find.subviews.compactMap { $0 as? NSTextField }.contains { $0.stringValue == "Match" } }
        editor.setSelectedRange(NSRange(location: 0, length: editor.string.utf16.count))
        editor.insertText("no-such-webview-match", replacementRange: NSRange(location: NSNotFound, length: 0))
        try await wait("WebKit no match in pane find bar") { find.subviews.compactMap { $0 as? NSTextField }.contains { $0.stringValue == "No matches" } }
        try XCTUnwrap(find.subviews.compactMap { $0 as? NSButton }.first { $0.toolTip == "Done (Escape)" }).performClick(nil)
        XCTAssertNil(pane.find)
        XCTAssertTrue(pane.webviewFocused)
        XCTAssertTrue(window.performKeyEquivalent(with: try command(window, "p", 35)))
        XCTAssertNotNil(app.palettePanel)
        app.closePalette()
        window.makeFirstResponder(pane.inputResponder)
        let sidebarItem = try XCTUnwrap(entry(realMenu, action: #selector(Sidebar.toggleSidebar(_:))))
        let sidebarOwner = privateOwner(host: .local, runtime: runtime, start: false)
        let sidebarTarget = sidebarItem.target
        defer { sidebarItem.target = sidebarTarget; sidebarOwner.close() }
        let sidebar = sidebarOwner.sidebar
        sidebarItem.target = sidebar
        let collapsed = sidebar.isCollapsed
        XCTAssertTrue(window.performKeyEquivalent(with: try command(window, "S", 1, mods: [.command, .shift])))
        XCTAssertNotEqual(sidebar.isCollapsed, collapsed)
        sidebar.toggleSidebar(nil)
        window.makeFirstResponder(pane.inputResponder)
        let menu = NSMenu()
        let root = NSMenuItem(title: "webview keys", action: nil, keyEquivalent: "")
        root.submenu = NSMenu()
        menu.addItem(root)
        NSApp.mainMenu = menu
        let probe = WebviewMenuProbe()
        for (key, code) in [("1", UInt16(18))] {
            let item = root.submenu!.addItem(withTitle: key, action: #selector(WebviewMenuProbe.invoke(_:)), keyEquivalent: key)
            item.target = probe
            item.keyEquivalentModifierMask = .command
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
                                                     windowNumber: window.windowNumber, context: nil, characters: key,
                                                     charactersIgnoringModifiers: key, isARepeat: false, keyCode: code))
            XCTAssertTrue(window.performKeyEquivalent(with: event))
        }
        XCTAssertEqual(probe.keys, ["1"])
        let before = web.url
        let rejected = webview.visualRejectedNavigations
        _ = try await webviewJS(web, "(()=>{location.href='https://example.invalid/';return true})()")
        try await wait("webview navigation refused") { webview.visualRejectedNavigations > rejected }
        XCTAssertEqual(web.url, before)
    }

    func testWebviewSocketConnectingCloseAndReload() async throws {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        let pane = try await webviewStart(toy: toy)
        let webview = try XCTUnwrap(pane.webviewView)
        let web = webview.browser
        _ = try await webviewJS(web, """
        (()=>{let opened=false,error=false;window.delayed=new WebSocket('/delayed');window.delayedResult=new Promise(resolve=>{delayed.onopen=()=>opened=true;delayed.onerror=()=>error=true;delayed.onclose=e=>resolve([opened,error,e.code,e.wasClean])});return true})()
        """)
        try await wait("toy received delayed upgrade") { toy.delayedCount == 1 }
        _ = try await webviewJS(web, "(()=>{delayed.close();return true})()")
        try await webviewEqual(web, "window.delayedResult", "[false,true,1006,false]")
        try await webviewEqual(web, "new Promise(resolve=>{window.live=new WebSocket('/echo');live.onopen=()=>resolve(true)})", "true")
        try await wait("one live socket before reload") { toy.socketCount == 1 }
        let rejected = webview.visualRejectedNavigations
        _ = try await webviewJS(web, "(()=>{location.href='/download';return true})()")
        try await wait("non-showable navigation refused") { webview.visualRejectedNavigations > rejected }
        try await webviewEqual(web, "new Promise(resolve=>{live.onmessage=e=>resolve(e.data);live.send('after-refusal')})", "\"after-refusal\"")
        let documents = webview.visualDocuments
        XCTAssertNotNil(web.reload())
        try await wait("new main-frame document loaded") { webview.visualDocuments > documents }
        try await webviewEqual(web, "window.echo", "\"hello:binary:blob\"")
        try await webviewEqual(web, "window.closedSocket", "[3001,\"done\",true]")
        try await wait("reload closed the previous socket") { toy.socketCount == 0 }
    }

    func testWebviewHiddenPagesAreEvictedAndLeaveShowsTerminal() async throws {
        let pane = try await webviewStart()
        let webview = try XCTUnwrap(pane.webviewView)
        let row = try XCTUnwrap(koModel?.pane(pane.pane))
        let page: KoSchema.Webview
        switch row.surface {
        case .terminal(let terminal): page = try XCTUnwrap(terminal.webview)
        case .page: XCTFail("Expected a terminal pane"); return
        }
        let marker = "kido-marker-" + UUID().uuidString
        try await webviewEqual(webview.browser, "(()=>{localStorage.setItem('\(marker)','present');return localStorage.getItem('\(marker)')})()", "\"present\"")
        let second = WebviewPaneView(pane: pane, client: try XCTUnwrap(client), dataStore: .nonPersistent())
        defer { second.close() }
        second.frame = webview.frame
        window.contentView?.addSubview(second)
        second.update(path: "/", serving: true)
        try await wait("second isolated webview page loaded") { second.browser.url != nil && !second.browser.isLoading }
        try await webviewEqual(second.browser, "localStorage.getItem('\(marker)')", "null")
        let channel = "kido-channel-" + UUID().uuidString
        for web in [webview.browser, second.browser] {
            try await webviewEqual(web, "(()=>{window.channelMessages=[];window.receiver=new BroadcastChannel('\(channel)');window.sender=new BroadcastChannel('\(channel)');receiver.onmessage=e=>channelMessages.push(e.data);return true})()", "true")
        }
        try await webviewEqual(webview.browser, "new Promise(resolve=>{receiver.onmessage=e=>{channelMessages.push(e.data);if(e.data==='probe')resolve(true)};sender.postMessage('probe')})", "true")
        try await webviewEqual(second.browser, "new Promise(resolve=>{receiver.onmessage=e=>{channelMessages.push(e.data);if(e.data==='barrier')resolve(channelMessages)};sender.postMessage('barrier')})", "[\"barrier\"]")
        for web in [webview.browser, second.browser] {
            try await webviewEqual(web, "(()=>{receiver.close();sender.close();return true})()", "true")
        }
        second.close()
        pane.isHidden = true
        session.updateWebview()
        await mainQueueFence()
        XCTAssertTrue(pane.webviewView === webview)
        try "app: {webview: {keep_hidden: 0}}\n".write(toFile: runtime.configFile, atomically: true, encoding: .utf8)
        try await wait("hidden webview page evicted") { pane.webviewView == nil && self.runtime.values.webview.keepHidden == 0 }
        pane.updateSurface(.terminal(.init(webview: page)))
        XCTAssertNil(pane.webviewView)
        pane.isHidden = false
        pane.updateSurface(.terminal(.init(webview: page)))
        XCTAssertNotNil(pane.webviewView)
        XCTAssertFalse(pane.webviewView === webview)
        let replacement = try XCTUnwrap(pane.webviewView)
        try await wait("evicted webview page loaded again") { replacement.browser.url != nil && !replacement.browser.isLoading }
        try await webviewEqual(replacement.browser, "localStorage.getItem('\(marker)')", "null")
        pane.updateSurface(.terminal(.init()))
        XCTAssertNil(pane.webviewView)
        XCTAssertNotNil(pane.surface)
    }
}
