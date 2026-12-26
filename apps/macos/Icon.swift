import AppKit

// Match the H / T monograms and product colors used on Android and Windows.
let team = CommandLine.arguments[1] == "RTeam"
let folder = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let bars: [[CGFloat]] = team ? [[10,30,28,6],[21,12,6,18]] : [[11,12,6,24],[31,12,6,24],[17,21,14,6]]
let color = team ? NSColor(srgbRed: 36/255, green: 83/255, blue: 143/255, alpha: 1)
                 : NSColor(srgbRed: 16/255, green: 106/255, blue: 92/255, alpha: 1)
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let size = points * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
                                      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        let context = NSGraphicsContext(bitmapImageRep: bitmap)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        let unit = CGFloat(size)/48
        context.cgContext.clear(CGRect(x: 0, y: 0, width: size, height: size))
        context.cgContext.scaleBy(x: unit, y: unit)
        let bg = NSBezierPath(roundedRect: NSRect(x: 4, y: 4, width: 40, height: 40), xRadius: 9, yRadius: 9)
        NSGradient(starting: color.blended(withFraction: 0.12, of: .white)!, ending: color)!.draw(in: bg, angle: -90)
        NSColor.white.setFill()
        for bar in bars {
            NSBezierPath(rect: NSRect(x: bar[0], y: bar[1], width: bar[2], height: bar[3])).fill()
        }
        NSGraphicsContext.restoreGraphicsState()
        let suffix = scale == 2 ? "@2x" : ""
        let name = "icon_\(points)x\(points)\(suffix).png"
        try bitmap.representation(using: .png, properties: [:])!.write(to: folder.appendingPathComponent(name))
    }
}
