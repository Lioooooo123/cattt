import SwiftUI

/// A4 初次见面 3/3。全屏草丛场景，对话气泡逐条淡入。
///
/// 这一屏的意义：**第一句话由猫先说** —— 用户是被认领的一方，不是操作者。
struct FirstMeetingStep: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.screenInsets) private var insets
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focused: Bool
    @State private var keyboardHeight: CGFloat = 0
    @State private var enterTicks = 0

    private var catThinking: Bool {
        let meeting = store.creationArchive.draft?.meeting
        return meeting == .greeting || meeting == .replyPending
    }

    var body: some View {
        GeometryReader { proxy in
            let contentWidth = proxy.size.width - Metrics.gutterOnboarding * 2

            ZStack {
                Image("meeting-3d")
                    .resizable()
                    .scaledToFill()
                    .frame(width: proxy.size.width, height: proxy.size.height)
                    .clipped()

                if !store.meetDone {
                    HStack {
                        Spacer()
                        Button {
                            focused = false
                            withAnimation(reduceMotion ? nil : .easeOut(duration: Metrics.fade)) {
                                store.skipMeet()
                            }
                        } label: {
                            Text("先去院子")
                                .font(Typo.sans(13))
                                .foregroundStyle(Palette.ink2)
                                .padding(.horizontal, 14)
                                .frame(minHeight: 34)
                                .background(Palette.card.opacity(0.8), in: Capsule(style: .continuous))
                                .contentShape(Rectangle().inset(by: -6))
                        }
                        .buttonStyle(PressScaleStyle())
                    }
                    .padding(.horizontal, Metrics.gutterOnboarding)
                    .padding(.top, max(insets.top + 10, 56))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                }

                bubbles(maxBubbleWidth: contentWidth * 0.84)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)

                footer
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)

            }
            .frame(width: proxy.size.width, height: proxy.size.height)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
                guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
                let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0.25
                let nextHeight = max(0, proxy.size.height - frame.minY)
                withAnimation(.easeOut(duration: duration)) {
                    keyboardHeight = nextHeight
                }
            }
        }
        .ignoresSafeArea()
        .sensoryFeedback(.impact(weight: .light), trigger: enterTicks)
    }

    private func bubbles(maxBubbleWidth: CGFloat) -> some View {
        VStack(spacing: 10) {
            ForEach(store.meetLines) { line in
                HStack(spacing: 0) {
                    if !line.isCat { Spacer(minLength: 0) }

                    Text(line.text)
                        .font(Typo.sans(15.5))
                        .lineHeight(1.85, size: 15.5)
                        .foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 17)
                        .padding(.vertical, 14)
                        .background(
                            line.isCat ? Palette.card.opacity(0.96) : Palette.chatBubbleUser,
                            in: RoundedRectangle(cornerRadius: Metrics.radiusLg, style: .continuous)
                        )
                        .frame(maxWidth: maxBubbleWidth)

                    if line.isCat { Spacer(minLength: 0) }
                }
                .transition(.opacity)
            }

            if catThinking {
                HStack(spacing: 0) {
                    MeetingThinkingBubble()
                    Spacer(minLength: 0)
                }
                .transition(.opacity)
            }
        }
        .padding(.horizontal, Metrics.gutterOnboarding)
        .padding(.bottom, keyboardHeight > 0 ? keyboardHeight + 80 : max(insets.bottom, 16) + 96)
        .animation(reduceMotion ? nil : .easeOut(duration: Metrics.fade), value: store.meetLines.count)
        .animation(reduceMotion ? nil : .easeOut(duration: Metrics.fadeFast), value: catThinking)
    }

    @ViewBuilder
    private var footer: some View {
        let bottomPad = keyboardHeight > 0 ? keyboardHeight + 12 : max(insets.bottom, 16) + 22
        if store.meetDone {
            PrimaryButton(height: Metrics.primaryButtonShort, subtle: true) {
                enterTicks += 1
                store.enterYard()
            } label: {
                Text("进院子")
                    .font(Typo.sans(16))
                    .tracking(track(0.1, 16))
            }
            .padding(.horizontal, Metrics.gutterOnboarding)
            .padding(.bottom, bottomPad)
            .transition(.opacity)
        } else {
            HStack(spacing: 0) {
                TextField("说点什么", text: $store.meetDraft)
                    .font(Typo.sans(15))
                    .foregroundStyle(Palette.ink)
                    .focused($focused)
                    .submitLabel(.send)
                    .onSubmit { focused = false; store.sendMeetReply() }
                    .disabled(store.meetReplyPending)
                    .padding(.horizontal, 18)
                    .frame(height: Metrics.primaryButtonShort)

                Button {
                    focused = false
                    store.sendMeetReply()
                } label: {
                    Icons.sendArrow(color: store.meetDraft.trimmed.isEmpty ? Palette.ink4 : Palette.ink)
                        .frame(width: 50, height: 50)
                }
                .buttonStyle(PressScaleStyle())
                .accessibilityLabel("发送")
                .disabled(store.meetDraft.trimmed.isEmpty || store.meetReplyPending || store.creationSaveFailed)
            }
            .background(Palette.card.opacity(0.86), in: Capsule())
            .softShadow()
            .padding(.horizontal, Metrics.gutterOnboarding)
            .padding(.bottom, bottomPad)
        }
    }
}

private struct MeetingThinkingBubble: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var active = false

    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(Palette.ink3)
                    .frame(width: 6, height: 6)
                    .opacity(reduceMotion ? 0.6 : (active ? 1 : 0.3))
                    .animation(
                        reduceMotion ? nil : .easeInOut(duration: 0.55)
                            .repeatForever(autoreverses: true)
                            .delay(Double(index) * 0.18),
                        value: active
                    )
            }
        }
        .padding(.horizontal, 16)
        .frame(height: 40)
        .background(Palette.card.opacity(0.92), in: RoundedRectangle(cornerRadius: Metrics.radiusLg, style: .continuous))
        .onAppear { active = true }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("正在想")
    }
}
