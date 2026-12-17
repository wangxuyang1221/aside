import AppKit
import ScreenCaptureKit

// Observe the composited test window independently of Chrome's screenshot pipeline.
final class Sink: NSObject, SCStreamOutput {
    let epoch = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime
    var previous = [UInt8]()

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard let image = sample.imageBuffer else { return }
        let time = Int64((epoch + sample.presentationTimeStamp.seconds) * 1000)
        CVPixelBufferLockBaseAddress(image, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        let bytes = CVPixelBufferGetBaseAddress(image)!.assumingMemoryBound(to: UInt8.self)
        let row = CVPixelBufferGetBytesPerRow(image)
        let w = CVPixelBufferGetWidth(image) / 4, h = CVPixelBufferGetHeight(image) / 4
        var rgb = [UInt8]()
        rgb.reserveCapacity(w * h * 3)
        var changed = 0
        for y in 0..<h {
            for x in 0..<w {
                let i = y * 4 * row + x * 16
                if !previous.isEmpty && abs(Int(previous[rgb.count + 1]) - Int(bytes[i + 1])) > 24 {
                    changed += 1
                }
                rgb.append(bytes[i + 2])
                rgb.append(bytes[i + 1])
                rgb.append(bytes[i])
            }
        }
        let percent = 100.0 * Double(changed) / Double(w * h)
        if previous.isEmpty || percent > 2 {
            var data = Data("P6\n\(w) \(h)\n255\n".utf8)
            data.append(contentsOf: rgb)
            try! data.write(to: URL(fileURLWithPath: "\(time).ppm"))
        }
        print(time, percent)
        fflush(stdout)
        previous = rgb
    }
}

@main struct Capture {
    static func main() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let pid = Int32(CommandLine.arguments[1])!
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let win = content.windows.first(where: {
            $0.owningApplication?.processID == pid && $0.frame.width > 700 && $0.frame.height > 500
        }) else { throw CocoaError(.fileNoSuchFile) }
        let cfg = SCStreamConfiguration()
        cfg.width = Int(win.frame.width)
        cfg.height = Int(win.frame.height)
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 120)
        cfg.queueDepth = 6
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = false
        cfg.ignoreShadowsSingleWindow = true
        let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: win), configuration: cfg, delegate: nil)
        let sink = Sink()
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: DispatchQueue(label: "capture"))
        try await stream.startCapture()
        while !FileManager.default.fileExists(atPath: "stop") {
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        try await stream.stopCapture()
    }
}
