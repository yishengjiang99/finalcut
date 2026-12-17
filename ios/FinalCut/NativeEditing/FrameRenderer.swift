import CoreImage
import CoreText
import Foundation
import UIKit

/// Applies the frame ops of an edit stack to one image with Core Image. The same chain
/// renders video frames (inside the `AVVideoComposition` handler) and photos, so preview,
/// thumbnails and export always match.
struct FrameRenderer: @unchecked Sendable {
    let ops: [NativeOp]
    /// Active window per op, aligned with `ops`. Nil covers the whole clip.
    let windows: [Range<Double>?]
    let sourceSize: CGSize
    /// Pre-rendered text overlays keyed by op index (Core Text, rendered once per edit).
    private let textImages: [Int: CIImage]
    /// Burned-in captions (final timeline) and their pre-rendered lines.
    let captions: [CaptionCue]
    let captionStyle: CaptionOverlayStyle
    private let captionImages: [Int: CIImage]
    /// Lyric / translated captions (cloud transcription), pre-rendered per line.
    let lyric: LyricCaptionTrack?
    private let lyricImages: [Int: LyricCaptionImage]
    /// Reused Vision requests for `segment` (temporal smoothing on video).
    private let segmentSession: SegmentSession

    init(ops: [NativeOp], sourceSize: CGSize, captions: [CaptionCue] = [], lyric: LyricCaptionTrack? = nil, windows: [Range<Double>?]? = nil, captionStyle: CaptionOverlayStyle = .standard, applyOverlayToLyric: Bool = false) {
        let sourceWindows = windows ?? []
        var frameOps: [NativeOp] = []
        var frameWindows: [Range<Double>?] = []
        for (index, op) in ops.enumerated() where op.isFrame {
            frameOps.append(op)
            frameWindows.append(index < sourceWindows.count ? sourceWindows[index] : nil)
        }
        self.ops = frameOps
        self.windows = frameWindows
        self.sourceSize = sourceSize
        var texts: [Int: CIImage] = [:]
        for (index, op) in frameOps.enumerated() {
            if case .text(let string, _, _, let size, let color) = op,
               let image = Self.renderText(string, fontSize: CGFloat(size), color: color) {
                texts[index] = image
            }
        }
        textImages = texts
        self.captions = captions
        self.captionStyle = captionStyle
        var size = sourceSize
        for op in frameOps { size = Self.size(after: op, from: size) }
        var lines: [Int: CIImage] = [:]
        for (index, cue) in captions.enumerated() {
            if let image = Self.renderCaption(cue.text, canvas: size, style: captionStyle) { lines[index] = image }
        }
        captionImages = lines
        let drawnLyric: LyricCaptionTrack?
        if applyOverlayToLyric, let lyric {
            drawnLyric = lyric.applyingCaptionStyle(captionStyle, canvasHeight: Double(size.height))
        } else {
            drawnLyric = lyric
        }
        self.lyric = drawnLyric
        var lyricLines: [Int: LyricCaptionImage] = [:]
        if let drawnLyric {
            for (index, line) in drawnLyric.lines.enumerated() {
                if let rendered = LyricCaptionRenderer.render(line, canvas: size, track: drawnLyric) { lyricLines[index] = rendered }
            }
        }
        lyricImages = lyricLines
        segmentSession = SegmentSession()
    }

    /// Canvas size after all frame ops (even-rounded for H.264).
    var outputSize: CGSize {
        var size = sourceSize
        for op in ops {
            size = Self.size(after: op, from: size)
        }
        return size
    }

    static func size(after op: NativeOp, from size: CGSize) -> CGSize {
        switch op {
        case .crop(_, _, let w, let h), .resize(let w, let h), .pad(let w, let h):
            return CGSize(width: w, height: h)
        case .rotate(let degrees):
            if NativeCanvas.isQuarterTurn(degrees), Int((degrees / 90).rounded()) % 2 != 0 {
                return CGSize(width: size.height, height: size.width)
            }
            return size
        case .levelHorizon:
            // CIStraightenFilter scales to fill the original extent.
            return size
        default:
            return size
        }
    }

    static func evenSize(_ size: CGSize) -> CGSize {
        CGSize(width: max(2, (Int(size.width.rounded()) / 2) * 2), height: max(2, (Int(size.height.rounded()) / 2) * 2))
    }

    /// Runs the chain. `image` must have its extent at the origin with size `sourceSize`.
    func apply(to input: CIImage) -> CIImage {
        applyOps(to: input, time: 0)
    }

    func applyOps(to input: CIImage, time: Double) -> CIImage {
        var image = input.transformed(by: CGAffineTransform(translationX: -input.extent.origin.x, y: -input.extent.origin.y))
        var size = sourceSize
        for (index, op) in ops.enumerated() {
            if index < windows.count, let window = windows[index], !window.contains(time) { continue }
            image = Self.apply(op, to: image, size: size, text: textImages[index], time: time, session: segmentSession)
            size = Self.size(after: op, from: size)
            image = image.cropped(to: CGRect(origin: .zero, size: size))
        }
        // Don't flatten alpha when the last visual op is background removal (photos export with transparency).
        let removedBackground = ops.contains { if case .segment(let s) = $0, s.action == "remove_background" { return true }; return false }
        if removedBackground { return image }
        let black = CIImage(color: .black).cropped(to: CGRect(origin: .zero, size: size))
        return image.composited(over: black)
    }

    /// The chain plus the caption active at `time` (seconds on the final timeline).
    func apply(to input: CIImage, time: Double) -> CIImage {
        let image = applyOps(to: input, time: time)
        if let lyric {
            guard let index = lyric.lineIndex(at: time), let rendered = lyricImages[index] else { return image }
            return rendered.image
                .transformed(by: CGAffineTransform(translationX: rendered.origin.x, y: rendered.origin.y))
                .composited(over: image)
        }
        guard let index = CaptionFormatter.cue(at: time, in: captions), let line = captionImages[index] else { return image }
        let size = image.extent.size
        let x = (size.width - line.extent.width) / 2
        let y = CGFloat(CaptionOverlayStyle.boxOriginY(canvasHeight: Double(size.height), boxHeight: Double(line.extent.height), style: captionStyle))
        return line.transformed(by: CGAffineTransform(translationX: x, y: y)).composited(over: image)
    }

    /// Caption text on a translucent black box, sized to the output canvas.
    static func renderCaption(_ string: String, canvas: CGSize, style: CaptionOverlayStyle = .standard) -> CIImage? {
        let short = Double(min(canvas.width, canvas.height))
        let fontSize = CGFloat(style.resolvedFontSize(shortSide: short))
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        let color: UIColor = style.textColor == .yellow
            ? UIColor(red: 1, green: 0.85, blue: 0.2, alpha: 1)
            : .white
        let font: UIFont = style.font == "Noto Sans CJK SC"
            ? LyricCaptionFont.font(size: fontSize)
            : UIFont.systemFont(ofSize: fontSize, weight: .semibold)
        let attributed = NSAttributedString(string: string, attributes: [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ])
        let maxWidth = canvas.width * 0.9
        let padding = (fontSize * 0.4).rounded()
        let bounds = attributed.boundingRect(with: CGSize(width: maxWidth - padding * 2, height: canvas.height),
                                             options: [.usesLineFragmentOrigin], context: nil)
        let textSize = CGSize(width: ceil(bounds.width), height: ceil(bounds.height))
        guard textSize.width > 0, textSize.height > 0 else { return nil }
        let size = CGSize(width: textSize.width + padding * 2, height: textSize.height + padding)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let rendered = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            UIColor.black.withAlphaComponent(0.6).setFill()
            UIBezierPath(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: padding / 2).fill()
            attributed.draw(with: CGRect(x: padding, y: padding / 2, width: textSize.width, height: textSize.height),
                            options: [.usesLineFragmentOrigin], context: nil)
        }
        guard let cg = rendered.cgImage else { return nil }
        return CIImage(cgImage: cg)
    }

    private static func apply(_ op: NativeOp, to image: CIImage, size: CGSize, text: CIImage?, time: Double, session: SegmentSession) -> CIImage {
        let w = size.width, h = size.height
        switch op {
        case .crop(let x, let y, let cw, let ch):
            // Top-left origin → CI bottom-left.
            let ciY = h - CGFloat(y) - CGFloat(ch)
            return image
                .cropped(to: CGRect(x: CGFloat(x), y: ciY, width: CGFloat(cw), height: CGFloat(ch)))
                .transformed(by: CGAffineTransform(translationX: -CGFloat(x), y: -ciY))

        case .rotate(let degrees):
            // Clockwise positive (server convention) → CI counter-clockwise radians.
            let radians = -degrees * .pi / 180
            let rotated = image.transformed(by: CGAffineTransform(rotationAngle: radians))
            if NativeCanvas.isQuarterTurn(degrees) {
                return rotated.transformed(by: CGAffineTransform(translationX: -rotated.extent.origin.x, y: -rotated.extent.origin.y))
            }
            // Other angles: rotate about the centre on the same canvas (black fill).
            let centred = image
                .transformed(by: CGAffineTransform(translationX: -w / 2, y: -h / 2))
                .transformed(by: CGAffineTransform(rotationAngle: radians))
                .transformed(by: CGAffineTransform(translationX: w / 2, y: h / 2))
            return centred

        case .flipHorizontal:
            return image.transformed(by: CGAffineTransform(scaleX: -1, y: 1).concatenating(CGAffineTransform(translationX: w, y: 0)))

        case .flipVertical:
            return image.transformed(by: CGAffineTransform(scaleX: 1, y: -1).concatenating(CGAffineTransform(translationX: 0, y: h)))

        case .resize(let nw, let nh):
            return image.transformed(by: CGAffineTransform(scaleX: CGFloat(nw) / w, y: CGFloat(nh) / h))

        case .pad(let pw, let ph):
            let scale = min(CGFloat(pw) / w, CGFloat(ph) / h)
            let dx = (CGFloat(pw) - w * scale) / 2
            let dy = (CGFloat(ph) - h * scale) / 2
            let fitted = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale).concatenating(CGAffineTransform(translationX: dx, y: dy)))
            return fitted.composited(over: CIImage(color: .black).cropped(to: CGRect(x: 0, y: 0, width: pw, height: ph)))

        case .colorControls(let brightness, let contrast, let saturation):
            return image.applyingFilter("CIColorControls", parameters: [
                kCIInputBrightnessKey: brightness,
                kCIInputContrastKey: contrast,
                kCIInputSaturationKey: saturation,
            ])

        case .hue(let degrees):
            return image.applyingFilter("CIHueAdjust", parameters: [kCIInputAngleKey: degrees * .pi / 180])

        case .colorFilter(let filter, let intensity):
            return applyColorFilter(filter, intensity: intensity, to: image)

        case .text(_, let x, let y, _, _):
            guard let text else { return image }
            let ciY = h - CGFloat(y) - text.extent.height
            return text.transformed(by: CGAffineTransform(translationX: CGFloat(x), y: ciY)).composited(over: image)

        case .levelHorizon(let radians):
            // Negated horizon angle, already stored on the op. The filter rotates and scales to fill.
            let filtered = image.applyingFilter(HorizonLevel.filterName, parameters: [
                kCIInputAngleKey: radians,
            ])
            return filtered
                .transformed(by: CGAffineTransform(translationX: -filtered.extent.origin.x, y: -filtered.extent.origin.y))
                .cropped(to: CGRect(origin: .zero, size: size))

        case .channelMixer, .colorAdjust, .applyFilter, .stylize, .blurSharpen, .lut, .vignetteGrain, .segment:
            return GroupedEffectRenderer.apply(op, to: image, size: size, time: time, session: session)

        default:
            return image
        }
    }

    // MARK: - Colour filters (server `buildColorFilter` parity)

    static let identity: [Double] = [1, 0, 0, 0, 1, 0, 0, 0, 1]
    static let sepia: [Double] = [0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131]
    static let gray: [Double] = [0.299, 0.587, 0.114, 0.299, 0.587, 0.114, 0.299, 0.587, 0.114]

    static func tint(_ keep: (Bool, Bool, Bool)) -> [Double] {
        [keep.0 ? 1 : 0.4, 0, 0, 0, keep.1 ? 1 : 0.4, 0, 0, 0, keep.2 ? 1 : 0.4]
    }

    /// 3×3 row-major matrix for a preset, mixed with identity by `intensity`.
    static func matrix(for filter: String, intensity: Double) -> [Double]? {
        let target: [Double]
        switch filter {
        case "red": target = tint((true, false, false))
        case "green": target = tint((false, true, false))
        case "blue": target = tint((false, false, true))
        case "yellow": target = tint((true, true, false))
        case "cyan": target = tint((false, true, true))
        case "magenta": target = tint((true, false, true))
        case "sepia": target = sepia
        case "grayscale", "black_and_white": target = gray
        case "warm":
            // Colour-matrix channel gains (R up, B down), scaled by intensity.
            target = [1.15, 0, 0, 0, 1.0, 0, 0, 0, 0.85]
        case "cool":
            target = [0.85, 0, 0, 0, 1.0, 0, 0, 0, 1.15]
        default: return nil
        }
        return zip(identity, target).map { $0 * (1 - intensity) + $1 * intensity }
    }

    static func applyColorFilter(_ filter: String, intensity: Double, to image: CIImage) -> CIImage {
        switch filter {
        case "invert":
            let inverted = image.applyingFilter("CIColorInvert")
            return intensity >= 1 ? inverted : blend(inverted, over: image, amount: intensity)
        case "vintage":
            let vintage = image.applyingFilter("CIPhotoEffectTransfer")
            return intensity >= 1 ? vintage : blend(vintage, over: image, amount: intensity)
        default:
            guard let m = matrix(for: filter, intensity: intensity) else { return image }
            var out = image.applyingFilter("CIColorMatrix", parameters: [
                "inputRVector": CIVector(x: m[0], y: m[1], z: m[2], w: 0),
                "inputGVector": CIVector(x: m[3], y: m[4], z: m[5], w: 0),
                "inputBVector": CIVector(x: m[6], y: m[7], z: m[8], w: 0),
                "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 1),
                "inputBiasVector": CIVector(x: 0, y: 0, z: 0, w: 0),
            ])
            if filter == "black_and_white" {
                out = out.applyingFilter("CIColorControls", parameters: [kCIInputContrastKey: 1 + 0.6 * intensity])
            }
            return out
        }
    }

    static func blend(_ top: CIImage, over bottom: CIImage, amount: Double) -> CIImage {
        let faded = top.applyingFilter("CIColorMatrix", parameters: ["inputAVector": CIVector(x: 0, y: 0, z: 0, w: amount)])
        return faded.composited(over: bottom)
    }

    // MARK: - Text

    static func renderText(_ string: String, fontSize: CGFloat, color: RGBAColor) -> CIImage? {
        let font = UIFont.systemFont(ofSize: fontSize, weight: .semibold)
        let attributed = NSAttributedString(string: string, attributes: [
            .font: font,
            .foregroundColor: UIColor(cgColor: color.cgColor),
        ])
        let bounds = attributed.boundingRect(with: CGSize(width: 8192, height: 8192), options: [.usesLineFragmentOrigin], context: nil)
        let size = CGSize(width: ceil(bounds.width), height: ceil(bounds.height))
        guard size.width > 0, size.height > 0 else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let rendered = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            attributed.draw(with: CGRect(origin: .zero, size: size), options: [.usesLineFragmentOrigin], context: nil)
        }
        guard let cg = rendered.cgImage else { return nil }
        return CIImage(cgImage: cg)
    }
}
