import Foundation

/// A tappable time in a transcript reply. Tapping seeks the preview.
struct TranscriptJump: Identifiable, Equatable, Codable {
    var id: UUID
    var label: String
    var seconds: Double

    init(id: UUID = UUID(), label: String, seconds: Double) {
        self.id = id
        self.label = label
        self.seconds = seconds
    }
}

struct CaptionDownloadChip: Identifiable, Equatable, Codable {
    var id: UUID
    /// Button label shown under the assistant bubble (e.g. "SRT", "VTT", "ES SRT").
    var label: String
    var filename: String
    /// Caption text content for share / export (soft chips — not burned video).
    var content: String

    init(
        id: UUID = UUID(),
        label: String,
        filename: String,
        content: String
    ) {
        self.id = id
        self.label = label
        self.filename = filename
        self.content = content
    }
}

struct ChatMessage: Identifiable, Equatable, Codable {
    enum Role: String, Codable {
        case user
        case assistant
        case system
        case tool
    }

    var id: UUID
    var role: Role
    var content: String
    /// Optional local thumbnails for inline result previews.
    var resultThumbnailURLs: [URL]
    /// Soft VTT/SRT download chips under assistant bubbles (captions flow).
    var downloadChips: [CaptionDownloadChip]
    /// Failed edit card (NATIVE_EDIT_UX.md §8). `content` then holds the card copy.
    var failureCard: EditFailureCard?
    /// Times the user can tap to seek the preview (speech answers).
    var jumps: [TranscriptJump]

    init(
        id: UUID = UUID(),
        role: Role,
        content: String,
        resultThumbnailURLs: [URL] = [],
        downloadChips: [CaptionDownloadChip] = [],
        failureCard: EditFailureCard? = nil,
        jumps: [TranscriptJump] = []
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.resultThumbnailURLs = resultThumbnailURLs
        self.downloadChips = downloadChips
        self.failureCard = failureCard
        self.jumps = jumps
    }

    enum CodingKeys: String, CodingKey {
        case id, role, content, resultThumbnailURLs, downloadChips, failureCard, jumps
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        role = try c.decode(Role.self, forKey: .role)
        content = try c.decode(String.self, forKey: .content)
        resultThumbnailURLs = try c.decodeIfPresent([URL].self, forKey: .resultThumbnailURLs) ?? []
        downloadChips = try c.decodeIfPresent([CaptionDownloadChip].self, forKey: .downloadChips) ?? []
        failureCard = try c.decodeIfPresent(EditFailureCard.self, forKey: .failureCard)
        jumps = try c.decodeIfPresent([TranscriptJump].self, forKey: .jumps) ?? []
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(role, forKey: .role)
        try c.encode(content, forKey: .content)
        try c.encode(resultThumbnailURLs, forKey: .resultThumbnailURLs)
        try c.encode(downloadChips, forKey: .downloadChips)
        try c.encodeIfPresent(failureCard, forKey: .failureCard)
        try c.encode(jumps, forKey: .jumps)
    }

    /// Assistant message rendering a failed edit card.
    static func failure(_ card: EditFailureCard) -> ChatMessage {
        ChatMessage(role: .assistant, content: card.copy, failureCard: card)
    }
}
