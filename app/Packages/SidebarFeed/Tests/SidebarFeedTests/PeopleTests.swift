import Foundation
import KoModel
import Testing
@testable import SidebarFeed

private func person(_ login: String, _ name: String? = nil, panes: [UInt32?] = []) -> KoSchema.Present {
    .init(devices: panes.enumerated().map { index, pane in .init(device: "\(login)-\(index)", pane: pane.map { PaneID(number: $0) }) },
          person: .init(login: login, name: name, owner: false))
}

private func model(_ people: [KoSchema.Present]) throws -> KoModel {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Fixtures/ko-tree.json")
    var model = try JSONDecoder().decode(KoModel.self, from: Data(contentsOf: url))
    model.people = people
    return model
}

private func names(_ people: [KoSchema.Present]) throws -> [String] {
    let model = try model(people)
    return model.peopleSorted.map { "\($0.mark.short)/\($0.mark.long)" }
}

@Test func aPersonHasTheFirstWordAndTheWholeNameElseTheLogin() throws {
    #expect(try names([person("ana", "Ana Lind"), person("bo")]) == ["Ana/Ana Lind", "bo/bo"])
    #expect(try names([person("a1", "Ana Lind"), person("a2", "Ana Berg")]) == ["Ana Berg/Ana Berg", "Ana Lind/Ana Lind"])
    #expect(try names([person("a1", "Ana Lind"), person("a2", "Ana Lind")]) == ["Ana Lind (a1)/Ana Lind (a1)", "Ana Lind (a2)/Ana Lind (a2)"])
}

@Test func peopleGoByNameWithoutCaseThenLogin() throws {
    let sorted = try model([person("c", "Cy"), person("b", "bo"), person("d", "cy")]).peopleSorted
    #expect(sorted.map(\.present.person.login) == ["b", "c", "d"])
}

private func marks(_ names: [String]) -> [PersonMark] {
    names.map { PersonMark(login: $0, short: $0, long: $0, devices: []) }
}

private func fitted(_ names: [String], _ width: CGFloat) -> String {
    peopleText(marks(names), width: width) { CGFloat($0.count) }
}

@Test func fourNamesShowThreeAndTheNumberOfTheRest() {
    let all = marks(["Ana", "Bo", "Cy", "Di", "Ed"])
    #expect([0, 1, 3, 4, 5].map { peopleText(Array(all.prefix($0)), width: 100) { CGFloat($0.count) } } == ["", "Ana", "Ana, Bo, Cy", "Ana, Bo, Cy +1", "Ana, Bo, Cy +2"])
}

@Test func namesGoFromTheEndThenTheLastOneIsCut() {
    let four = ["Ana", "Bo", "Cy", "Di"]
    #expect([14, 13, 10, 9, 6, 5].map { fitted(four, CGFloat($0)) } == ["Ana, Bo, Cy +1", "Ana, Bo +2", "Ana, Bo +2", "Ana +3", "Ana +3", "A… +3"])
    #expect(fitted(["Katarzyna", "Bo", "Cy", "Di"], 10) == "Katarz… +3")
    #expect([fitted(four, 4), fitted(["Ana"], 2), fitted(["Ana"], 1)] == ["", "A…", ""])
}

@Test func aPersonIsAtEachPaneOfTheirDevicesOnce() throws {
    let marks = try model([person("ana", panes: [1, 1, nil]), person("bo", panes: [1, 2])]).peopleMarks
    #expect(marks.mapValues { $0.map(\.login) } == [PaneID(number: 1): ["ana", "bo"], PaneID(number: 2): ["bo"]])
    #expect(marks[PaneID(number: 2)]?.first?.tooltip == "bo · bo-0, bo-1")
}

@Test func theTooltipHasEachDeviceNameOnceInOrder() {
    let mark = PersonMark(login: "bo", short: "bo", long: "bo", devices: ["mac", "phone", "mac"])
    #expect(mark.tooltip == "bo · mac, phone")
}

@Test func onlyThePanesOwnRowHasNames() {
    let records: [KoSchema.ProgramRecord] = [.working(.init(id: "task"))]
    guard case .item(var item, let window) = pane(0, records: records) else {
        Issue.record("the fixture has no item")
        return
    }
    item.people = [PersonMark(login: "ana", short: "Ana", long: "Ana", devices: [])]
    let snapshot = makeSnapshot([.item(item, window)], client: 99)
    #expect(sidebarRows(snapshot, expanded: snapshot.sidebarRowIDs).map { $0.people.map(\.login) } == [["ana"], []])
}
