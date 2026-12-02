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
        // Generic .movie (not QuickTime first): asking for QuickTime made Photos
        // transcode — and downscale — an MP4 to a smaller .mov. The saved
        // extension comes from the file itself. Photos only guarantee this
        // file exists during the transfer closure.
        FileRepresentation(importedContentType: .movie) { received in
            try copyMovie(from: received.file)
        }
        // Photos: keep the real type (heic/jpeg/png/…), then normalise below.
        FileRepresentation(importedContentType: .image) { received in
            let type = UTType(filenameExtension: received.file.pathExtension.lowercased()) ?? .image
            return try copy(from: received.file, contentType: type.conforms(to: .image) ? type : .image)
        }
    }

    /// Movie-only Transferable for `load(from:)`. A dedicated type means the
    /// load can request `.movie` without also advertising QuickTime, which
    /// would invite Photos to transcode. Pair with `preferredItemEncoding:
    /// .current` on every PhotosPicker so the file is the one in the library.
    struct OriginalMovie: Transferable, Sendable {
        let video: ImportedVideo

        static var transferRepresentation: some TransferRepresentation {
            FileRepresentation(importedContentType: .movie) { received in
                OriginalMovie(video: try ImportedVideo.copyMovie(from: received.file))
            }
        }
    }

    /// Loads a picked item as the asset's own file. Movies go through
    /// `OriginalMovie` first; photos keep the existing `ImportedVideo`
    /// Transferable path (the image representation).
    static func load(from item: PhotosPickerItem) async throws -> ImportedVideo? {
        do {
            if let original = try await item.loadTransferable(type: OriginalMovie.self) {
                Telemetry.shared.track("import_media", props: [
                    "via": "original_movie",
                    "ext": original.video.url.pathExtension.lowercased(),
                ])
                return original.video
            }
        } catch {
            // Photo, or the original movie representation was unavailable.
        }
        let video = try await item.loadTransferable(type: ImportedVideo.self)
        if let video {
            Telemetry.shared.track("import_media", props: [
                "via": "transferable", "ext": video.url.pathExtension.lowercased(),
            ])
        }
        return video
    }

    /// Copies a movie while keeping its own container (an MP4 stays `.mp4`).
    /// `public.movie` has a preferred extension of `mov`, so passing `.movie`
    /// alone would rename a file that has no recognizable movie extension.
    static func copyMovie(from source: URL) throws -> ImportedVideo {
        let type = UTType(filenameExtension: source.pathExtension.lowercased()) ?? .movie
        return try copy(from: source, contentType: type.conforms(to: .movie) ? type : .movie)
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
