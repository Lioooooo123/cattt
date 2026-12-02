import SwiftUI
import UIKit

/// 从已选定方向稿提取的颜色与光位；细纤维留在背景，不进入卡片或图标底座。
/// 纤维纹路在首次使用时一次性离屏渲染为 256×256 平铺图，避免每次 SwiftUI 布局重绘 1600 条独立路径。
struct PageBackground: View {
    private static let grainTile: UIImage = {
        let side: CGFloat = 256
        let format = UIGraphicsImageRendererFormat()
        format.scale = UIScreen.main.scale
        format.opaque = false
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { ctx in
            let cg = ctx.cgContext
            cg.setStrokeColor(UIColor(Palette.ink).withAlphaComponent(0.025).cgColor)
            cg.setLineWidth(0.5)
            for i in 0..<240 {
                let x = CGFloat((i * 127 + 19) % 251) / 251 * side
                let y = CGFloat((i * 233 + 41) % 241) / 241 * side
                cg.move(to: CGPoint(x: x, y: y))
                cg.addLine(to: CGPoint(x: x + CGFloat(i % 3 + 1), y: y + 1))
            }
            cg.strokePath()
        }
    }()

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                Palette.bg
                RadialGradient(colors: [Palette.pageGlow, Palette.pageGlow.opacity(0)], center: .center,
                               startRadius: 0, endRadius: proxy.size.width * 0.85)
                    .scaleEffect(x: 1, y: 0.65)
                    .offset(x: proxy.size.width * 0.22, y: -proxy.size.height * 0.38)
                Image(uiImage: Self.grainTile)
                    .resizable(resizingMode: .tile)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
