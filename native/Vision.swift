import AppKit
import Foundation
import ScreenCaptureKit
import Vision

struct WindowCapture {
    let image: CGImage
    let size: CGSize
    let box: CGRect
    let window: Window
    static func capture(_ w: Window, pid: pid_t, maxWidth: Int, crop: [Double]?) throws -> WindowCapture {
        guard CGPreflightScreenCaptureAccess() else {
            throw Problem(
                "screen_permission",
                "Window capture needs Screen & System Audio Recording permission for the host. Use AX if unavailable."
            )
        }
        guard let id = w.cgID, let frame = w.element.frame, frame.width >= 8, frame.height >= 8 else {
            throw Problem(
                "window_unavailable",
                "Could not uniquely match the requested AX window. Bring it forward and inspect again.")
        }
        var result: SCShareableContent?
        var failure: Error?
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, error in
            DispatchQueue.main.async {
                result = content
                failure = error
            }
        }
        spinUntil(4) { result != nil || failure != nil }
        guard
            let record = result?.windows.first(where: { $0.windowID == id && $0.owningApplication?.processID == pid })
        else {
            throw Problem(
                "no_sc_window",
                failure?.localizedDescription
                    ?? "Window hidden, minimized, or not uniquely available to ScreenCaptureKit.")
        }
        guard zip(frame.json, record.frame.json).allSatisfy({ abs($0 - $1) <= 1.2 }) else {
            throw Problem("window_moved", "Capture coordinates changed. Inspect again.")
        }
        let filter = SCContentFilter(desktopIndependentWindow: record)
        let config = SCStreamConfiguration()
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        config.shouldBeOpaque = true
        let scale = min(2.0, min(CGFloat(maxWidth) / frame.width, 2800 / frame.height))
        config.width = max(1, Int((frame.width * scale).rounded()))
        config.height = max(1, Int((frame.height * scale).rounded()))
        var captured: CGImage?
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, error in
            DispatchQueue.main.async {
                captured = img
                failure = error
            }
        }
        spinUntil(4) { captured != nil || failure != nil }
        guard let frameImage = captured, w.element.frame == frame else {
            throw Problem(
                "capture_changed", failure?.localizedDescription ?? "Window geometry changed or capture timed out.")
        }
        let full = CGRect(origin: .zero, size: frame.size)
        var image = frameImage
        var box = full
        if let crop = crop {
            guard crop.count == 4, crop[2] > 1, crop[3] > 1 else {
                throw Problem("bad_crop", "Use [x,y,width,height] in window points.")
            }
            box = CGRect(x: crop[0], y: crop[1], width: crop[2], height: crop[3])
            guard full.contains(box),
                let cut = image.cropping(
                    to: CGRect(
                        x: box.minX * scale, y: box.minY * scale, width: box.width * scale, height: box.height * scale
                    ))
            else {
                throw Problem("bad_crop", "Crop must be entirely inside the window.", ["bounds": full.json])
            }
            image = cut
        }
        return WindowCapture(image: image, size: frame.size, box: box, window: w)
    }
    func recognize() throws -> [Obj] {
        let req = VNRecognizeTextRequest()
        req.recognitionLanguages = ["zh-Hans", "en-US"]
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([req])
        return (req.results ?? []).prefix(350).compactMap { entry -> Obj? in
            guard let top = entry.topCandidates(1).first else { return nil }
            let b = entry.boundingBox
            let f = CGRect(
                x: box.minX + b.minX * box.width, y: box.minY + (1 - b.maxY) * box.height,
                width: b.width * box.width, height: b.height * box.height)
            return ["text": top.string, "confidence": top.confidence, "bounds": f.json]
        }
    }
    func json(_ args: Obj) throws -> Obj {
        let token = window.geometry
        var d: Obj = [
            "window": window.key, "geometry": token, "title": window.title,
            "width": size.width, "height": size.height, "crop": box.json,
            "pixels": [image.width, image.height],
            "units": "Window-relative points. Origin top left. OCR boxes use the same units.",
        ]
        if args.flag("ocr") { d["text"] = try recognize() }
        if !args.flag("textOnly") {
            let bitmap = NSBitmapImageRep(cgImage: image)
            guard let jpg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.90]),
                jpg.count < 5_000_000
            else {
                throw Problem("image_too_large", "Use a smaller crop or maxWidth.")
            }
            d["_image"] = jpg.base64EncodedString()
        }
        return observed(d)
    }
}

extension Window {
    var geometry: String { "g_" + hashKey(key, String(describing: element.frame?.json ?? []), String(cgID ?? 0)) }
}

extension Session {
    func screenshot(_ args: Obj) throws -> Obj {
        let w = try window(args.str("window"))
        let shot = try WindowCapture.capture(
            w, pid: pid, maxWidth: max(360, min(3000, args.int("maxWidth", 1500))), crop: args["crop"] as? [Double])
        var d = try shot.json(args)
        d["project"] = projectKey
        return d
    }
}
