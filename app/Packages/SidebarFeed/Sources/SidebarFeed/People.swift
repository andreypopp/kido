import Foundation
import KoModel

/// A person as a surface shows them.
public struct PersonMark: Equatable, Sendable {
    public let login: String
    public let short: String
    public let long: String
    public let devices: [String]

    public init(login: String, short: String, long: String, devices: [String]) {
        self.login = login
        self.short = short
        self.long = long
        self.devices = devices
    }

    public var tooltip: String {
        let name = long == login || long.hasSuffix("(\(login))") ? long : "\(long) (\(login))"
        let named = devices.enumerated().filter { !$0.element.isEmpty && devices.firstIndex(of: $0.element) == $0.offset }.map(\.element).joined(separator: ", ")
        return named.isEmpty ? name : name + " · " + named
    }
}

/// The short names that fit `width`: names go from the end and "+N" counts them. One name that does not fit is cut.
public func peopleText(_ marks: [PersonMark], width: CGFloat, measure: (String) -> CGFloat) -> String {
    for shown in stride(from: min(3, marks.count), to: 0, by: -1) {
        let names = marks.prefix(shown).map(\.short).joined(separator: ", ")
        let rest = marks.count > shown ? " +\(marks.count - shown)" : ""
        if measure(names + rest) <= width { return names + rest }
        guard shown == 1 else { continue }
        var cut = names
        while cut.count > 1 {
            cut.removeLast()
            if measure(cut + "…" + rest) <= width { return cut + "…" + rest }
        }
    }
    return ""
}

private func longName(_ person: KoSchema.Person) -> String {
    person.name ?? person.login
}

private func firstName(_ person: KoSchema.Person) -> String {
    person.name?.split(separator: " ").first.map(String.init) ?? person.login
}

private func precedes(_ a: (name: String, login: String), _ b: (name: String, login: String)) -> Bool {
    (a.name.lowercased(), a.login) < (b.name.lowercased(), b.login)
}

/// The people of several panes, each once, in the order of the lists.
func peopleMerged(_ marks: [PersonMark]) -> [PersonMark] {
    Dictionary(marks.map { ($0.login, $0) }, uniquingKeysWith: { first, _ in first }).values
        .sorted { precedes(($0.long, $0.login), ($1.long, $1.login)) }
}

// The rule of koa/person.ts.
private func mark(_ present: KoSchema.Present, among people: [KoSchema.Present]) -> PersonMark {
    let person = present.person
    func clash(_ text: (KoSchema.Person) -> String) -> Bool {
        people.contains { $0.person.login != person.login && text($0.person) == text(person) }
    }
    let full = person.name.map { "\($0) (\(person.login))" } ?? person.login
    let long = clash(longName) ? full : longName(person)
    let short = clash(firstName) ? long : firstName(person)
    return PersonMark(login: person.login, short: short, long: long, devices: present.devices.map(\.device))
}

extension KoModel {
    /// The other people, by long name without case, then by login.
    public var peopleSorted: [(present: KoSchema.Present, mark: PersonMark)] {
        people.sorted { precedes((longName($0.person), $0.person.login), (longName($1.person), $1.person.login)) }
            .map { ($0, mark($0, among: people)) }
    }

    public var peopleMarks: [PaneID: [PersonMark]] {
        var marks: [PaneID: [PersonMark]] = [:]
        for (present, mark) in peopleSorted {
            for pane in Set(present.devices.compactMap(\.pane)) {
                marks[pane, default: []].append(mark)
            }
        }
        return marks
    }
}
