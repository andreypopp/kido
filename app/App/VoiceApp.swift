import Foundation
import KoClientKit
import KoModel
import SidebarFeed
import VoiceLive

/// The app of a page in focus, over the two paths of `onVoice` (webview/app/voice.ts).
@MainActor final class VoiceApp {
    struct Pane: Hashable {
        let connection: UUID
        let key: Connection.PaneKey
    }

    struct Place: Equatable {
        let pane: Pane
        let location: String
        /// A page that begins to serve is asked again.
        let serving: Bool
    }

    enum Update: Decodable {
        case message(VoiceUpdate, id: String?), location(String)

        private enum Key: CodingKey { case type, text, id, location }
        private enum Kind: String, Decodable { case say, note, location }
        init(from decoder: Decoder) throws {
            let object = try decoder.container(keyedBy: Key.self)
            func message(_ update: (String) -> VoiceUpdate) throws -> Self {
                .message(update(try object.decode(String.self, forKey: .text)), id: try object.decodeIfPresent(String.self, forKey: .id))
            }
            self = switch try object.decode(Kind.self, forKey: .type) {
            case .say: try message(VoiceUpdate.say)
            case .note: try message(VoiceUpdate.note)
            case .location: .location(try object.decode(String.self, forKey: .location))
            }
        }
    }

    enum End { case finished, failed(String), noVoice }

    private static let answersWithin = Duration.seconds(1)
    let place: Place
    private let connection: Connection
    private let asksAgainAfter: Duration
    private(set) var answer = VoicePage.Answer.app(.asking) { didSet { if answer != oldValue { changed() } } }
    private let changed: () -> Void
    private var reading: Task<Void, Never>?

    init(_ place: Place, connection: Connection, asksAgainAfter: Duration, changed: @escaping () -> Void) {
        (self.place, self.connection, self.asksAgainAfter, self.changed) = (place, connection, asksAgainAfter, changed)
    }

    func open() {
        guard reading == nil else { return }
        reading = Task { [weak self, connection, place, asksAgainAfter] in
            let location = place.location.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
            while !Task.isCancelled {
                do {
                    for try await value in connection.webviewEvents(pane: place.pane.key.pane, path: "/@rpc/@voice/context?location=" + location) {
                        self?.answer = .app(.known(try JSONDecoder().decode(String.self, from: Data(value.utf8))))
                    }
                    return
                } catch WebviewEventsError.http(404) { self?.answer = .absent; return }
                catch WebviewEventsError.unsent, WebviewEventsError.lost, WebviewEventsError.http(410), WebviewEventsError.http(429), WebviewEventsError.http(502...503) {}
                catch { self?.answer = .app(.unknown); return }
                try? await Task.sleep(for: asksAgainAfter)
            }
        }
        Task { [weak self] in
            try? await Task.sleep(for: Self.answersWithin)
            if let self, answer == .app(.asking) { answer = .app(.unknown) }
        }
    }

    func close() {
        reading?.cancel()
        reading = nil
    }

    func request(_ text: String, at location: String, update: (Update) -> Void) async -> End {
        do {
            let body = try JSONEncoder().encode(["location": location, "text": text])
            for try await value in connection.webviewEvents(pane: place.pane.key.pane, path: "/@rpc/@voice/request", body: body) {
                update(try JSONDecoder().decode(Update.self, from: Data(value.utf8)))
            }
            return .finished
        } catch WebviewEventsError.http(404) { return .noVoice }
        catch { return .failed(Self.failure(error)) }
    }

    private static func failure(_ error: Error) -> String {
        switch error {
        case WebviewEventsError.failed(let message): message
        case WebviewEventsError.unsent, WebviewEventsError.http(410): "The server is not connected. Nothing was sent."
        case WebviewEventsError.http(503): "The app is not ready. Nothing was sent."
        case WebviewEventsError.http(429): "The app has too many open requests. Nothing was sent."
        case WebviewEventsError.http(413): "The request is too long. Nothing was sent."
        case WebviewEventsError.http(let status) where status < 500: "The app refused the request with HTTP status \(status). Nothing was sent."
        default: "The connection to the app was lost. The message may have arrived."
        }
    }
}
