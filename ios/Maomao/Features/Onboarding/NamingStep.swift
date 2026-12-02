import SwiftUI

/// A3 命名 2/3。木牌实时预览 + 建议名 + 1–8 字校验。
struct NamingStep: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.screenInsets) private var insets
    @FocusState private var focused: Bool
    @State private var keyboardHeight: CGFloat = 0
    @State private var pickTicks = 0

    private var trimmed: String { store.nameDraft.trimmed }
    private var overLimit: Bool { trimmed.count > 8 }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("给它起个名字")
                            .font(Typo.serif(25, bold: true))
                            .foregroundStyle(Palette.ink)

                        Text("它会用这个名字认自己。以后也能改。")
                            .font(Typo.sans(13.5))
                            .lineHeight(1.85, size: 13.5)
                            .foregroundStyle(Palette.ink3)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Metrics.gutterOnboarding)
                    .padding(.top, 26)

                    woodSign
                        .padding(.top, 28)

                    nameField
                        .padding(.horizontal, Metrics.gutterOnboarding)
                        .padding(.top, 24)
                        .padding(.bottom, 16)
                }
            }
            .scrollIndicators(.hidden)
            .scrollDismissesKeyboard(.interactively)

            HStack {
                Spacer()
                OnboardingNextButton(enabled: store.isNameValid) {
                    focused = false
                    store.onboardingNext()
                }
            }
            .padding(.horizontal, Metrics.gutterOnboarding)
            .padding(.top, 10)
            .padding(.bottom, keyboardHeight > 0 ? keyboardHeight + 12 : max(insets.bottom, 16) + 22)
        }
        .contentShape(Rectangle())
        .onTapGesture { focused = false }
        .sensoryFeedback(.selection, trigger: pickTicks)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
            let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0.25
            let screenHeight = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first?.screen.bounds.height ?? 0
            let nextHeight = screenHeight > 0 ? max(0, screenHeight - frame.minY) : 0
            withAnimation(.easeOut(duration: duration)) {
                keyboardHeight = nextHeight
            }
        }
    }

    // MARK: - 木牌

    private var woodSign: some View {
        VStack(spacing: 0) {
            Text(trimmed.isEmpty ? "还没有名字" : trimmed)
                .font(trimmed.isEmpty ? Typo.sans(17) : Typo.serif(30, bold: true))
                .tracking(trimmed.isEmpty ? 0 : track(0.16, 30))
                .foregroundStyle(trimmed.isEmpty ? Palette.signPlaceholder : Palette.ink2)
                .lineLimit(1)
                .minimumScaleFactor(0.5)
                .frame(minHeight: 34)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 18)
                .padding(.vertical, 22)
                .background(Palette.signFace, in: RoundedRectangle(cornerRadius: 5))
                .overlay(
                    RoundedRectangle(cornerRadius: 5)
                        .strokeBorder(Palette.signEdge, lineWidth: 2)
                )

            // 牌柱。顶边和牌面底边重合，所以这里不用特意去掉它。
            UnevenRoundedRectangle(bottomLeadingRadius: 3, bottomTrailingRadius: 3)
                .fill(Palette.signPost)
                .overlay(
                    UnevenRoundedRectangle(bottomLeadingRadius: 3, bottomTrailingRadius: 3)
                        .strokeBorder(Palette.signEdge, lineWidth: 2)
                )
                .frame(width: 13, height: 42)
        }
        .frame(width: 244)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(trimmed.isEmpty ? "还没有名字" : "名字预览：\(trimmed)")
    }

    // MARK: - 输入 + 建议名

    private var nameField: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                TextField("输入名字", text: $store.nameDraft)
                    .font(Typo.sans(17))
                    .tracking(track(0.06, 17))
                    .foregroundStyle(Palette.ink)
                    .focused($focused)
                    .submitLabel(.done)
                    .onSubmit {
                        focused = false
                        if store.isNameValid { store.onboardingNext() }
                    }
                    // 输入即清错。长度校验在「下一步」时做，不打断输入。
                    .onChange(of: store.nameDraft) { store.nameError = nil }

                if !store.nameDraft.isEmpty {
                    Button {
                        store.nameDraft = ""
                        store.nameError = nil
                    } label: {
                        Icons.close(size: IconSize.sm, color: Palette.ink4)
                            .frame(width: 28, height: 28)
                            .contentShape(Circle())
                    }
                    .buttonStyle(PressScaleStyle())
                    .accessibilityLabel("清空名字")
                }

                Text("\(trimmed.count) / 8")
                    .font(Typo.sans(12))
                    .tabularNumbers()
                    .foregroundStyle(overLimit ? Palette.accent : Palette.ink4)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 54)
            .background(Palette.card.opacity(0.86), in: Capsule())
            .overlay(
                Capsule().stroke(overLimit ? Palette.accent.opacity(0.7) : .clear, lineWidth: 1)
            )
            .softShadow()

            if let error = store.nameError ?? (overLimit ? "名字最多 8 个字" : nil) {
                Text(error)
                    .font(Typo.sans(12.5))
                    .foregroundStyle(Palette.accent)
                    .padding(.top, 8)
            }

            FlowLayout(spacing: 8) {
                ForEach(store.nameSuggestions, id: \.self) { name in
                    let selected = trimmed == name
                    Button {
                        focused = false
                        store.nameDraft = name
                        store.nameError = nil
                        pickTicks += 1
                    } label: {
                        Text(name)
                            .font(Typo.sans(13.5, weight: selected ? .medium : .regular))
                            .foregroundStyle(selected ? Palette.ink : Palette.ink2)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(selected ? Palette.paper : Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                            .overlay(
                                RoundedRectangle(cornerRadius: Metrics.radiusCard)
                                    .stroke(selected ? Palette.paperRule : .clear, lineWidth: 1)
                            )
                    }
                    .buttonStyle(PressScaleStyle())
                }

                Button {
                    store.rerollNames()
                    pickTicks += 1
                } label: {
                    Chip(text: "再换一批", size: 13.5, color: Palette.ink3, horizontalPadding: 14)
                }
                .buttonStyle(PressScaleStyle())
            }
            .padding(.top, 14)
        }
    }
}
