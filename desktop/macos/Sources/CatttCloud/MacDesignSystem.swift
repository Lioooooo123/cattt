import AppKit
import CatttCore
import SwiftUI

// MARK: - 自适应暖米白毛毡配色（对齐 iOS Palette，并完整适配 macOS 深色外观）

enum MacPalette {
  static let bg = dynamic(light: 0xF5F5F3, dark: 0x1C1F1E)
  static let sidebar = dynamic(light: 0xEFEFEC, dark: 0x222625)
  static let card = dynamic(light: 0xFFFFFF, dark: 0x282C2B)
  static let inset = dynamic(light: 0xEAEAE6, dark: 0x323736)
  static let chip = dynamic(light: 0xECECE8, dark: 0x353B39)
  static let paper = dynamic(light: 0xF6EEDC, dark: 0x332D23)
  static let paperRule = dynamic(light: 0xE4D7BA, dark: 0x4E4433)
  static let paperInk = dynamic(light: 0x7A5C3A, dark: 0xD8BC94)

  static let ink = dynamic(light: 0x29312F, dark: 0xF0F2F0)
  static let ink2 = dynamic(light: 0x49514F, dark: 0xC6CECB)
  static let ink3 = dynamic(light: 0x66706D, dark: 0x95A09C)
  static let ink4 = dynamic(light: 0x8A9490, dark: 0x6F7A76)

  static let accent = dynamic(light: 0xB45138, dark: 0xE07A5F)
  static let accentSoft = dynamic(light: 0xF6E6E1, dark: 0x3E2722)
  static let accentInk = Color.white
  static let switchOn = dynamic(light: 0x6E8A6E, dark: 0x82A682)

  static let bubbleCat = dynamic(light: 0xFFFFFF, dark: 0x2D3231)
  static let bubbleUser = dynamic(light: 0xF1E8DB, dark: 0x43382B)
  static let rule = dynamic(light: 0xE0E2DF, dark: 0x3A403E)
  static let divider = dynamic(light: 0xECEEEB, dark: 0x343A38)
  static let shadow = Color.black.opacity(0.06)

  static let toastFill = dynamic(light: 0x29312F, dark: 0xF2F4F2)
  static let toastText = dynamic(light: 0xF7F7F5, dark: 0x1D2120)

  private static func dynamic(light: UInt32, dark: UInt32) -> Color {
    Color(
      nsColor: NSColor(name: nil) { appearance in
        let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        return nsColor(hex: isDark ? dark : light)
      }
    )
  }

  private static func nsColor(hex: UInt32) -> NSColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255
    let g = CGFloat((hex >> 8) & 0xFF) / 255
    let b = CGFloat(hex & 0xFF) / 255
    return NSColor(srgbRed: r, green: g, blue: b, alpha: 1)
  }
}

enum MacMetrics {
  static let radiusSm: CGFloat = 8
  static let radiusCard: CGFloat = 12
  static let radiusControl: CGFloat = 14
  static let radiusLg: CGFloat = 18
}

enum MacTypo {
  private static let serifName: String? = {
    let candidates = ["NotoSerifSC-Regular", "STSongti-SC-Regular", "Songti SC"]
    let available = Set(NSFontManager.shared.availableFonts)
    return candidates.first(where: { available.contains($0) })
  }()

  private static let serifBoldName: String? = {
    let candidates = ["NotoSerifSC-Bold", "STSongti-SC-Bold", "NotoSerifSC-SemiBold", "STSongti-SC-Regular"]
    let available = Set(NSFontManager.shared.availableFonts)
    return candidates.first(where: { available.contains($0) })
  }()

  static func serif(_ size: CGFloat, bold: Bool = false) -> Font {
    if let name = (bold ? serifBoldName : serifName) {
      return .custom(name, size: size)
    }
    return .system(size: size, weight: bold ? .bold : .regular, design: .serif)
  }

  static func sans(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
    .system(size: size, weight: weight, design: .default)
  }

  static func mono(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
    .system(size: size, weight: weight, design: .monospaced)
  }
}

extension View {
  func macSoftShadow() -> some View {
    shadow(color: MacPalette.shadow, radius: 10, x: 0, y: 4)
  }
}

// MARK: - 通用视觉部件

struct MacCard<Content: View>: View {
  var padding: CGFloat = 16
  var background: Color = MacPalette.card
  var border: Color = MacPalette.rule.opacity(0.65)
  @ViewBuilder let content: () -> Content

  var body: some View {
    content()
      .padding(padding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        background,
        in: RoundedRectangle(cornerRadius: MacMetrics.radiusControl, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: MacMetrics.radiusControl, style: .continuous)
          .stroke(border, lineWidth: 1)
      )
      .macSoftShadow()
  }
}

struct MacPrimaryButton: View {
  let title: String
  var loading: Bool = false
  var disabled: Bool = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        if loading {
          ProgressView()
            .controlSize(.small)
            .tint(MacPalette.accentInk)
        }
        Text(title)
          .font(MacTypo.sans(13.5, weight: .medium))
      }
      .foregroundStyle(MacPalette.accentInk)
      .padding(.horizontal, 16)
      .frame(minHeight: 34)
      .background(
        (disabled || loading) ? MacPalette.accent.opacity(0.42) : MacPalette.accent,
        in: RoundedRectangle(cornerRadius: MacMetrics.radiusSm, style: .continuous)
      )
    }
    .buttonStyle(.plain)
    .disabled(disabled || loading)
  }
}

struct MacSecondaryButton: View {
  let title: String
  var systemImage: String? = nil
  var loading: Bool = false
  var disabled: Bool = false
  var destructive: Bool = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if loading {
          ProgressView().controlSize(.small)
        } else if let systemImage {
          Image(systemName: systemImage).font(.system(size: 11.5, weight: .medium))
        }
        Text(title)
          .font(MacTypo.sans(13, weight: .medium))
      }
      .foregroundStyle(destructive ? MacPalette.accent : MacPalette.ink2)
      .padding(.horizontal, 12)
      .frame(minHeight: 32)
      .background(
        MacPalette.card,
        in: RoundedRectangle(cornerRadius: MacMetrics.radiusSm, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: MacMetrics.radiusSm, style: .continuous)
          .stroke(destructive ? MacPalette.accent.opacity(0.45) : MacPalette.rule, lineWidth: 1)
      )
    }
    .buttonStyle(.plain)
    .disabled(disabled || loading)
  }
}

/// 团子还没吐字时的三点等待；「减少动态效果」打开时静止。
struct TypingDots: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    TimelineView(.periodic(from: .now, by: 0.18)) { context in
      let step = reduceMotion ? -1 : Int(context.date.timeIntervalSinceReferenceDate / 0.18) % 3
      HStack(spacing: 4) {
        ForEach(0..<3, id: \.self) { i in
          Circle()
            .fill(MacPalette.ink3)
            .frame(width: 6, height: 6)
            .opacity(step < 0 ? 0.6 : (step == i ? 0.9 : 0.3))
        }
      }
      .animation(.easeInOut(duration: 0.18), value: step)
    }
    .accessibilityHidden(true)
  }
}

enum MacToastKind: Equatable {
  case info, success, error
}

struct MacToastState: Equatable {
  let id = UUID()
  let kind: MacToastKind
  let message: String
}

struct MacToastBanner: View {
  let toast: MacToastState
  let onDismiss: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      Circle()
        .fill(dotColor)
        .frame(width: 7, height: 7)
      Text(toast.message)
        .font(MacTypo.sans(13))
        .foregroundStyle(toast.kind == .error ? MacPalette.ink : MacPalette.toastText)
        .lineLimit(2)
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(toast.kind == .error ? MacPalette.ink3 : MacPalette.toastText.opacity(0.75))
          .frame(width: 22, height: 22)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 9)
    .background(
      toast.kind == .error ? MacPalette.accentSoft : MacPalette.toastFill,
      in: Capsule(style: .continuous)
    )
    .overlay(
      Capsule(style: .continuous)
        .stroke(toast.kind == .error ? MacPalette.accent.opacity(0.55) : .clear, lineWidth: 1)
    )
    .shadow(color: Color.black.opacity(0.14), radius: 14, x: 0, y: 6)
  }

  private var dotColor: Color {
    switch toast.kind {
    case .info: return MacPalette.paperInk
    case .success: return MacPalette.switchOn
    case .error: return MacPalette.accent
    }
  }
}

// MARK: - 中文文案映射（不裸露后端英文枚举）

enum MacLocalization {
  static func destination(_ dest: YardDestination) -> String {
    switch dest {
    case .house: return "蘑菇屋"
    case .tree: return "树屋"
    case .bed: return "猫窝"
    case .grass: return "草地"
    case .pond: return "池塘"
    case .fence: return "栅栏"
    }
  }

  static func weather(_ weather: Weather) -> String {
    switch weather {
    case .sunny: return "晴"
    case .cloudy: return "阴"
    case .rain: return "雨"
    }
  }

  static func activity(_ raw: String) -> String {
    switch raw {
    case "sit", "sit_idle": return "安静坐着"
    case "sleep", "sleep_idle", "nest_sleep": return "正在睡觉"
    case "doze", "doze_idle": return "打瞌睡"
    case "drink", "drink_lap", "drink_down": return "在喝水"
    case "walk", "stroll": return "在院子里散步"
    case "run", "run_stride": return "在草地上小跑"
    case "groom", "groom_idle": return "在慢慢理毛"
    case "stretch", "stretch_hold": return "在伸懒腰"
    case "play", "chase", "flower", "pond": return "在玩耍"
    case "watch", "nest_watch", "fence_rest": return "在看院子"
    case "scratch": return "在树干上磨爪"
    case "pet", "happy", "happy_idle": return "很开心"
    case "rest": return "在歇着"
    default: return "在院子里待着"
    }
  }

  static func mood(_ raw: String) -> String {
    switch raw {
    case "calm": return "平静"
    case "happy": return "开心"
    case "sleepy": return "困倦"
    case "curious": return "好奇"
    case "sulk": return "有点闷"
    case "sad": return "有点难过"
    case "playful": return "想玩"
    default: return "安稳"
    }
  }

  static func ticketKind(_ raw: String) -> String {
    switch raw {
    case "reminder", "followup": return "约好的提醒"
    case "delegation", "errand": return "托付的事"
    case "cat_diary": return "每日猫日记"
    default: return "事项"
    }
  }

  static func ticketStatus(_ raw: String) -> String {
    switch raw {
    case "queued": return "排队中"
    case "scheduled": return "已排期"
    case "running": return "进行中"
    case "waiting_input": return "等你补充"
    case "done", "completed": return "已完成"
    case "cancelled": return "已取消"
    case "failed": return "未完成"
    default: return raw
    }
  }

  static func provider(_ preset: ByokProviderPreset) -> String {
    switch preset {
    case .deepseek: return "DeepSeek"
    case .openrouter: return "OpenRouter"
    case .openai: return "OpenAI"
    case .gemini: return "Gemini"
    case .custom: return "自定义兼容接口"
    }
  }
}
