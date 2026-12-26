import AppKit
import CoreImage
import ScreenCaptureKit

// Started only for an authenticated, user-initiated request. Only the system
// picker chooses the window. The helper has no network or workbench credentials.
@available(macOS 14.0, *)
final class WindowCapture: NSObject, SCContentSharingPickerObserver, SCStreamDelegate, SCStreamOutput {
    private let frames = DispatchQueue(label: "AgentFlow.window")
    private let context = CIContext()
    private var stream: SCStream?
    private var latest: CVPixelBuffer?
    private var changed = false
    private var requested = false
    private var generation: UInt32 = 0
    private var indicator: NSStatusItem?
    private var agentName = ""

    func choose(agent: String, origin: String, account: String) {
        agentName = agent
        DispatchQueue.global().async {
            while let command = readLine() {
                self.frames.async {
                    switch command {
                    case "pause": self.requested = false; return
                    case "start": self.generation &+= 1; self.changed = true
                    case "next": break
                    default: exit(3)
                    }
                    self.requested = true
                    self.writeFrame()
                }
            }
            exit(0) // The connector closed its pipe.
        }

        NSApp.activate(ignoringOtherApps: true)
        let prompt = NSAlert()
        prompt.messageText = "允许其他设备查看 \(agent) 窗口？"
        prompt.informativeText = "\(origin) 的账号 \(account) 请求查看。请选择一个窗口，其全部内容将向此账号共享，最长一小时。可在菜单栏随时停止。"
        prompt.addButton(withTitle: "选择窗口…")
        prompt.addButton(withTitle: "取消")
        guard prompt.runModal() == .alertFirstButtonReturn else { exit(2) }

        let picker = SCContentSharingPicker.shared
        var config = SCContentSharingPickerConfiguration()
        config.allowedPickerModes = [.singleWindow]
        config.allowsChangingSelectedContent = false
        picker.defaultConfiguration = config
        picker.maximumStreamCount = 1
        picker.add(self)
        picker.isActive = true
        picker.present(using: .window)
    }

    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) { exit(2) }
    func contentSharingPickerStartDidFailWithError(_ error: Error) { exit(3) }
    func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        DispatchQueue.main.async {
            guard self.stream == nil, stream == nil, filter.style == .window else { exit(3) }
            let size = filter.contentRect.size
            guard size.width > 0, size.height > 0 else { exit(3) }
            let scale = min(CGFloat(filter.pointPixelScale), 1920 / max(size.width, size.height))
            let options = SCStreamConfiguration()
            options.width = max(2, Int(size.width * scale))
            options.height = max(2, Int(size.height * scale))
            options.preservesAspectRatio = true
            options.ignoreShadowsSingleWindow = true
            options.minimumFrameInterval = CMTime(value: 1, timescale: 4)
            options.queueDepth = 3
            options.capturesAudio = false
            let selected = SCStream(filter: filter, configuration: options, delegate: self)
            self.stream = selected
            do {
                try selected.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.frames)
                selected.startCapture { error in if error != nil { exit(3) } }
            } catch { exit(3) }

            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item.button?.title = "窗口共享"
            let menu = NSMenu()
            let stop = menu.addItem(withTitle: "停止共享窗口 · \(self.agentName)", action: #selector(self.stop(_:)), keyEquivalent: "")
            stop.target = self
            item.menu = menu
            self.indicator = item
            let notifications = NSWorkspace.shared.notificationCenter
            for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
                notifications.addObserver(self, selector: #selector(self.stop(_:)), name: name, object: nil)
            }
        }
    }

    @objc private func stop(_ sender: Any?) { exit(0) }
    func stream(_ stream: SCStream, didStopWithError error: Error) { exit(3) }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid,
              let items = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let value = items.first?[.status] as? Int, let status = SCFrameStatus(rawValue: value) else { return }
        if status == .stopped || status == .blank || status == .suspended { exit(0) }
        guard status == .complete, let buffer = sample.imageBuffer else { return }
        if latest == nil { send(Data()) } // zero length announces local approval
        latest = buffer
        changed = true
        writeFrame()
    }

    // No encoding while idle. Keep at most one surface and never queue old frames.
    private func writeFrame() {
        guard requested, changed, let buffer = latest else { return }
        requested = false
        changed = false
        let image = CIImage(cvPixelBuffer: buffer)
        let quality = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
        for factor in [1.0, 0.72, 0.5] {
            let scaled = image.transformed(by: CGAffineTransform(scaleX: factor, y: factor))
            if let data = context.jpegRepresentation(of: scaled, colorSpace: CGColorSpaceCreateDeviceRGB(), options: [quality: 0.8]),
               data.count <= 512 * 1024 {
                send(data)
                return
            }
        }
        exit(3)
    }

    private func send(_ data: Data) {
        var size = UInt32(data.count).bigEndian
        var number = generation.bigEndian
        var header = Data(bytes: &size, count: 4)
        header.append(Data(bytes: &number, count: 4))
        FileHandle.standardOutput.write(header)
        if !data.isEmpty { FileHandle.standardOutput.write(data) }
    }
}

if #available(macOS 14.0, *), CommandLine.arguments.count == 4 {
    let app = NSApplication.shared
    let capture = WindowCapture()
    app.setActivationPolicy(.accessory)
    DispatchQueue.main.async {
        capture.choose(agent: CommandLine.arguments[1], origin: CommandLine.arguments[2], account: CommandLine.arguments[3])
    }
    app.run()
} else { exit(4) }
