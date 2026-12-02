import CoreTransferable
import Foundation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// A video or photo owned by the app, independent of the picker/provider's temporary access.
/// Photos keep their original format; they are edited on the device with Core Image.
struct ImportedVideo: Transferable, Sendable {
    let url: URL

    var isPhoto: Bool { MediaMIME.isImage(url: url) }

    /// Real MIME type of the imported file (derived from its extension, which is kept
    /// consistent with the transferred content type).
    var mimeType: String { MediaMIME.mimeType(for: url) }

    static var transferRepresentation: some TransferRepresentation {
        // Most specific first so the saved extension matches the real container.
        FileRepresentation(importedContentType: .quickTimeMovie) { received in
            try copy(from: received.file, contentType: .quickTimeMovie)
        }
        FileRepresentation(importedContentType: .mpeg4Movie) { received in
            try copy(from: received.file, contentType: .mpeg4Movie)
        }
        FileRepresentation(importedContentType: .movie) { received in
            // Photos only guarantees this file exists during the transfer closure.
            try copy(from: received.file, contentType: .movie)
        }
        // Photos: keep the real type (heic/jpeg/png/…), then normalise below.
        FileRepresentation(importedContentType: .image) { received in
            let type = UTType(filenameExtension: received.file.pathExtension.lowercased()) ?? .image
            return try copy(from: received.file, contentType: type.conforms(to: .image) ? type : .image)
        }
    }

    /// Loads a picked item, asking the provider for the asset's OWN file type
    /// first. The Transferable representations below prefer QuickTime, and
    /// Photos transcodes — and downscales — an MP4 asset to satisfy that: a
    /// 720×960 pick arrived in the app as a 360×480 .mov, and every later edit
    /// and export faithfully preserved the smaller file. A provider's
    /// registered identifiers are ordered most specific first, so the first
    /// movie type in the list is the file as stored; loading that
    /// representation returns the original. Falls back to the Transferable
    /// load when no movie representation is registered (photos keep their
    /// existing path) or the original load fails.
    static func load(from item: PhotosPickerItem) async throws -> ImportedVideo? {
        if let type = originalMovieType(from: item.itemProvider.registeredTypeIdentifiers) {
            do {
                let video = try await loadFileRepresentation(from: item.itemProvider, type: type)
                Telemetry.shared.track("import_media", props: [
                    "via": "provider_original", "type": type.identifier,
                    "ext": video.url.pathExtension.lowercased(),
                ])
                return video
            } catch {
                // Fall through to the Transferable load below.
            }
        }
        let video = try await item.loadTransferable(type: ImportedVideo.self)
        if let video {
            Telemetry.shared.track("import_media", props: [
                "via": "transferable", "ext": video.url.pathExtension.lowercased(),
            ])
        }
        return video
    }

    /// The asset's own movie type among a provider's registered identifiers:
    /// the first that conforms to .movie (providers register most specific
    /// first). Nil when the item has no movie representation.
    static func originalMovieType(from registeredTypeIdentifiers: [String]) -> UTType? {
        for identifier in registeredTypeIdentifiers {
            if let type = UTType(identifier), type.conforms(to: .movie) {
                return type
            }
        }
        return nil
    }

    private static func loadFileRepresentation(from provider: NSItemProvider, type: UTType) async throws -> ImportedVideo {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                if let url {
                    // The file exists only for the duration of this handler.
                    continuation.resume(with: Result { try copy(from: url, contentType: type) })
                } else {
                    continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown))
                }
            }
        }
    }

    static func copy(from source: URL, contentType: UTType? = nil) throws -> ImportedVideo {
        let accessed = source.startAccessingSecurityScopedResource()
        defer { if accessed { source.stopAccessingSecurityScopedResource() } }

        // Preserve the filename/container type without collisions between imports.
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ImportedVideos", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let name = contentType.map { MediaMIME.filename(for: source, contentType: $0) } ?? source.lastPathComponent
        let destination = directory.appendingPathComponent(name)
        do {
            try FileManager.default.copyItem(at: source, to: destination)
            if MediaMIME.isImage(url: destination) || (contentType?.conforms(to: .image) ?? false) {
                // Photos are edited on the device in their original format (HEIC included).
                // Only the opt-in cloud path converts to JPEG (`PhotoTranscoder.uploadablePhoto`).
                guard PhotoTranscoder.decodedType(of: destination) != nil,
                      PhotoTranscoder.orientedPixelSize(of: destination) != nil else {
                    throw PhotoTranscoder.TranscodeError.unreadable
                }
            }
            return ImportedVideo(url: destination)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }
}
