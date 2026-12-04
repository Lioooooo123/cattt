import CatttCore
import SwiftUI
import UIKit

/// 云端小院引导与管理页：承接登录、单人建院 / 6 位邀请码加入、房间切换与 BYOK 模型密钥配置。
/// 遵循 maomao-ui 规范：米白毛毡底、白卡软投影、衬线标题与克制的暖珊瑚强调色。
struct CloudV3Sheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss

    @State private var showEndpointEditor = false
    @State private var endpointText = ""
    @State private var loginTab: LoginTab = .email
    @State private var nickname = ""
    @State private var email = ""
    @State private var appleIdentityToken = ""
    @State private var appleNonce = ""
    @State private var inviteInput = ""
    @State private var byokProvider: ByokProviderPreset = .deepseek
    @State private var byokKey = ""
    @State private var byokBaseURL = ""
    @State private var byokSmart = ""
    @State private var byokFast = ""
    @State private var showByokEditor = false
    @State private var confirmDiscardLogout = false
    @State private var proactive: Bool?
    @State private var savingProactive = false
    @State private var copiedInvite = false

    private var proactiveSection: some View {
        VStack(alignment: .leading, spacing: 11) {
            ListContainer {
                Button {
                    guard let current = proactive, let bridge = store.cloudV3 else { return }
                    savingProactive = true
                    Task {
                        defer { savingProactive = false }
                        do {
                            let value = try await bridge.session.api.setProactive(!current)
                            if store.cloudV3 === bridge {
                                proactive = value.allowProactive
                                if proactive == true { await store.syncCloudV3Push(bridge) }
                            }
                        } catch { store.backendStatus = "主动联系设置保存失败" }
                    }
                } label: {
                    HStack {
                        Text("允许团子主动找我").font(Typo.sans(14.5))
                        Spacer()
                        ShareToggle(isOn: proactive == true)
                    }
                    .padding(.horizontal, 15).padding(.vertical, 14)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(proactive == nil || savingProactive)
                .accessibilityValue(proactive == true ? "已允许" : "未允许")
            }
            Text("关闭时，说好的约定、托付和团子的日记仍会保留。")
                .font(Typo.sans(12)).foregroundStyle(Palette.ink4)
        }
        .task(id: store.cloudV3?.session.currentUserId) {
            proactive = nil
            guard let bridge = store.cloudV3 else { return }
            do {
                let value = try await bridge.session.api.settings()
                if !Task.isCancelled { proactive = value.allowProactive }
            } catch { if !Task.isCancelled { store.backendStatus = "主动联系设置读取失败" } }
        }
    }

    private enum LoginTab: String, CaseIterable {
        case email = "邮箱登录"
        case apple = "Apple 凭证"
    }

    private var needsHousehold: Bool {
        store.cloudV3SignedIn && (store.cloudV3?.session.needsHousehold == true || store.cloudV3Conversations.isEmpty)
    }

    private var hasHousehold: Bool {
        store.cloudV3SignedIn && !needsHousehold
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    header

                    if let status = store.backendStatus, !status.isEmpty {
                        statusBanner(status)
                    }

                    if !store.cloudV3SignedIn {
                        loginSection
                    } else if needsHousehold {
                        householdSetupSection
                    } else {
                        householdReadySection
                        proactiveSection
                        byokSection
                    }

                    endpointDisclosure

                    if store.cloudV3SignedIn {
                        logoutSection
                    }
                }
                .padding(.horizontal, 24)
                .padding(.top, 12)
                .padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { PageBackground().ignoresSafeArea() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                        .font(Typo.sans(15))
                        .foregroundStyle(Palette.ink2)
                }
            }
            .preferredColorScheme(.light)
            .onAppear {
                if endpointText.isEmpty {
                    endpointText = store.backend.baseURL.absoluteString
                }
                if store.backend.isCloudV3 {
                    store.fetchCloudV3ByokStatus()
                }
            }
            .confirmationDialog("有尚未同步的内容，确认放弃并退出？", isPresented: $confirmDiscardLogout, titleVisibility: .visible) {
                Button("放弃未同步内容并退出", role: .destructive) {
                    Task {
                        do {
                            try await store.disconnectCloudV3(leaving: false, discardUnsynced: true)
                        } catch {
                            store.backendStatus = "退出失败：\(error.localizedDescription)"
                        }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("还有消息或日记等待上传。如果现在退出，这些未同步内容将被清除。")
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(headerTitle)
                .font(Typo.serif(26, bold: true))
                .tracking(track(0.04, 26))
                .foregroundStyle(Palette.ink)
            Text(headerSubtitle)
                .font(Typo.sans(13.5))
                .lineHeight(1.75, size: 13.5)
                .foregroundStyle(Palette.ink3)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var headerTitle: String {
        if !store.cloudV3SignedIn { return "登录云端小院" }
        if needsHousehold { return "创建或加入小院" }
        return "云端小院"
    }

    private var headerSubtitle: String {
        if !store.cloudV3SignedIn {
            return "登录同一个云端小院后，你们可以在各自的手机和电脑上一起照看这只猫。"
        }
        if needsHousehold {
            return "先自己开一间小院，随时可以生成 6 位邀请码让伴侣加入；或者直接输入对方的邀请码。"
        }
        return "小院状态、群聊与日记实时同步；单聊彼此私密，\(store.catName)会记着你们的小事。"
    }

    private func statusBanner(_ text: String) -> some View {
        HStack(spacing: 10) {
            Circle()
                .fill(hasHousehold ? Palette.switchOn : Palette.accent)
                .frame(width: 7, height: 7)
            Text(text)
                .font(Typo.sans(13))
                .foregroundStyle(Palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(Palette.paper.opacity(0.9), in: RoundedRectangle(cornerRadius: Metrics.radiusCard, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radiusCard, style: .continuous)
                .stroke(Palette.paperRule, lineWidth: 1)
        )
    }

    // MARK: - Step 1: 登录

    private var loginSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                ForEach(LoginTab.allCases, id: \.self) { tab in
                    let selected = loginTab == tab
                    Button {
                        withAnimation(.easeOut(duration: Metrics.fadeFast)) { loginTab = tab }
                    } label: {
                        Text(tab.rawValue)
                            .font(Typo.sans(13, weight: selected ? .medium : .regular))
                            .foregroundStyle(selected ? Palette.ink : Palette.ink3)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(selected ? Palette.card : Palette.chip, in: Capsule(style: .continuous))
                    }
                    .buttonStyle(PressScaleStyle())
                }
            }

            ListContainer {
                VStack(spacing: 0) {
                    fieldRow(label: "称呼") {
                        TextField("伴侣看到的昵称（如 小鱼）", text: $nickname)
                            .font(Typo.sans(14.5))
                            .foregroundStyle(Palette.ink)
                            .textContentType(.nickname)
                    }
                    ListDivider()
                    if loginTab == .email {
                        fieldRow(label: "邮箱") {
                            TextField("输入邮箱地址", text: $email)
                                .font(Typo.sans(14.5))
                                .foregroundStyle(Palette.ink)
                                .keyboardType(.emailAddress)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                    } else {
                        fieldRow(label: "令牌") {
                            TextField("Apple Identity Token", text: $appleIdentityToken)
                                .font(Typo.mono(12))
                                .foregroundStyle(Palette.ink)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                        ListDivider()
                        fieldRow(label: "Nonce") {
                            TextField("可选 Nonce", text: $appleNonce)
                                .font(Typo.mono(12))
                                .foregroundStyle(Palette.ink)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                    }
                }
            }

            PrimaryButton(enabled: canSubmitLogin) {
                submitLogin()
            } label: {
                Text("登录并连接小院")
                    .font(Typo.sans(15.5, weight: .medium))
            }
        }
    }

    private var canSubmitLogin: Bool {
        switch loginTab {
        case .email: return !email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .apple: return !appleIdentityToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    private func submitLogin() {
        guard store.setCloudV3Endpoint(endpointText) else { return }
        let name = nickname.trimmingCharacters(in: .whitespacesAndNewlines)
        switch loginTab {
        case .email:
            store.loginCloudV3(.email(email.trimmingCharacters(in: .whitespacesAndNewlines)), nickname: name)
        case .apple:
            let nonce = appleNonce.trimmingCharacters(in: .whitespacesAndNewlines)
            store.loginCloudV3(
                .identityToken(appleIdentityToken.trimmingCharacters(in: .whitespacesAndNewlines),
                               nonce: nonce.isEmpty ? nil : nonce),
                nickname: name
            )
        }
    }

    // MARK: - Step 2: 建院或加入

    private var householdSetupSection: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 12) {
                SectionTitle(text: "创建我的小院")
                Text("先一个人开院养猫，随时可以生成邀请码叫上伴侣。")
                    .font(Typo.sans(13))
                    .foregroundStyle(Palette.ink3)
                PrimaryButton {
                    store.createCloudV3Household()
                } label: {
                    Text("创建新小院")
                        .font(Typo.sans(15.5, weight: .medium))
                }
            }
            .padding(18)
            .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusLg, style: .continuous))
            .softShadow()

            VStack(alignment: .leading, spacing: 12) {
                SectionTitle(text: "加入伴侣的小院")
                Text("输入对方生成的 6 位邀请码。")
                    .font(Typo.sans(13))
                    .foregroundStyle(Palette.ink3)

                HStack(spacing: 10) {
                    TextField("6 位邀请码", text: $inviteInput)
                        .font(Typo.mono(16))
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .onChange(of: inviteInput) { _, value in
                            let cleaned = value.uppercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
                            let capped = String(cleaned.prefix(6))
                            if capped != value { inviteInput = capped }
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: Metrics.minTap)
                        .background(Palette.bg, in: RoundedRectangle(cornerRadius: Metrics.radiusCard, style: .continuous))

                    PrimaryButton(height: Metrics.minTap, horizontalPadding: 20, enabled: inviteInput.count == 6) {
                        store.joinCloudV3Household(code: inviteInput)
                    } label: {
                        Text("加入")
                            .font(Typo.sans(14.5, weight: .medium))
                    }
                }
            }
            .padding(18)
            .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusLg, style: .continuous))
            .softShadow()
        }
    }

    // MARK: - Step 3: 已加入小院

    private var householdReadySection: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionTitle(text: "聊天空间")
            ListContainer {
                ForEach(Array(store.cloudV3Conversations.enumerated()), id: \.element.id) { index, room in
                    if index > 0 { ListDivider() }
                    let active = store.cloudV3ConversationID == room.id
                    Button {
                        store.switchCloudV3Conversation(room.id)
                    } label: {
                        HStack(spacing: 12) {
                            Text(room.title)
                                .font(Typo.sans(14.5, weight: active ? .medium : .regular))
                                .foregroundStyle(Palette.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if active {
                                Icons.check(color: Palette.accent)
                            }
                        }
                        .padding(.horizontal, 15)
                        .padding(.vertical, 14)
                        .frame(minHeight: Metrics.minTap)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(PressScaleStyle())
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    SectionTitle(text: "邀请伴侣")
                    Spacer()
                    TextLink(text: store.cloudV3InviteCode.isEmpty ? "生成 6 位邀请码" : "重新生成", size: 13) {
                        copiedInvite = false
                        store.inviteCloudV3()
                    }
                }

                if !store.cloudV3InviteCode.isEmpty {
                    HStack(spacing: 12) {
                        Text(store.cloudV3InviteCode)
                            .font(Typo.mono(20))
                            .tracking(track(0.18, 20))
                            .foregroundStyle(Palette.ink)
                            .textSelection(.enabled)
                        Spacer()
                        Button {
                            UIPasteboard.general.string = store.cloudV3InviteCode
                            copiedInvite = true
                            store.flash("邀请码已复制")
                        } label: {
                            Chip(text: copiedInvite ? "已复制" : "复制", size: 12.5, color: Palette.accent)
                        }
                        .buttonStyle(PressScaleStyle())
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                    .background(Palette.paper, in: RoundedRectangle(cornerRadius: Metrics.radiusCard, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Metrics.radiusCard, style: .continuous)
                            .stroke(Palette.paperRule, lineWidth: 1)
                    )
                }
            }

            if store.onboarding != nil {
                PrimaryButton {
                    store.onboarding = nil
                    dismiss()
                } label: {
                    Text("直接进云端小院")
                        .font(Typo.sans(15.5, weight: .medium))
                }
            }
        }
    }

    // MARK: - BYOK 模型密钥

    private var byokSection: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack {
                SectionTitle(text: "对话模型密钥")
                Spacer()
                if let mask = store.cloudV3KeyMask {
                    Chip(text: "已配置 \(mask)", size: 11.5, color: Palette.ink2)
                } else {
                    Chip(text: "未配置", size: 11.5, color: Palette.accent)
                }
            }

            Text("单把密钥由家庭共享并加密存储，自动分配对话与记忆双档模型。")
                .font(Typo.sans(12.5))
                .foregroundStyle(Palette.ink3)

            if (showByokEditor || store.cloudV3KeyMask == nil)
                ? byokProvider != .deepseek
                : store.cloudV3Provider.map({ $0 != "deepseek" }) == true {
                Text("联网查询目前只在 DeepSeek 下可用")
                    .font(Typo.sans(12.5))
                    .foregroundStyle(Palette.ink3)
            }

            if showByokEditor || store.cloudV3KeyMask == nil {
                ListContainer {
                    VStack(spacing: 0) {
                        HStack {
                            Text("服务商")
                                .font(Typo.sans(14))
                                .foregroundStyle(Palette.ink2)
                            Spacer()
                            Picker("服务商", selection: $byokProvider) {
                                Text("DeepSeek").tag(ByokProviderPreset.deepseek)
                                Text("OpenRouter").tag(ByokProviderPreset.openrouter)
                                Text("OpenAI").tag(ByokProviderPreset.openai)
                                Text("Gemini").tag(ByokProviderPreset.gemini)
                                Text("自定义接口").tag(ByokProviderPreset.custom)
                            }
                            .tint(Palette.accent)
                        }
                        .padding(.horizontal, 15)
                        .padding(.vertical, 10)
                        .frame(minHeight: Metrics.minTap)

                        if byokProvider == .custom {
                            ListDivider()
                            fieldRow(label: "地址") {
                                TextField("https://.../v1", text: $byokBaseURL)
                                    .font(Typo.mono(12))
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                            ListDivider()
                            fieldRow(label: "主模型") {
                                TextField("对话模型 ID", text: $byokSmart)
                                    .font(Typo.mono(12))
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                            ListDivider()
                            fieldRow(label: "快模型") {
                                TextField("记忆/路由模型 ID", text: $byokFast)
                                    .font(Typo.mono(12))
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                        }

                        ListDivider()
                        fieldRow(label: "密钥") {
                            SecureField("粘贴 API Key", text: $byokKey)
                                .font(Typo.mono(12))
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                    }
                }

                PrimaryButton(
                    height: Metrics.minTap,
                    enabled: !byokKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    let key = byokKey
                    byokKey = ""
                    store.configureCloudV3Byok(
                        provider: byokProvider,
                        key: key,
                        verify: true,
                        baseUrl: byokProvider == .custom ? byokBaseURL : nil,
                        smart: byokProvider == .custom ? byokSmart : nil,
                        fast: byokProvider == .custom ? byokFast : nil
                    )
                    showByokEditor = false
                } label: {
                    Text("验证并保存密钥")
                        .font(Typo.sans(14.5, weight: .medium))
                }
            } else {
                TextLink(text: "更换模型密钥", size: 13) { showByokEditor = true }
            }
        }
    }

    // MARK: - 连接地址（折叠）

    private var endpointDisclosure: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(.easeOut(duration: Metrics.fadeFast)) { showEndpointEditor.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Text("连接地址设置")
                        .font(Typo.sans(13))
                        .foregroundStyle(Palette.ink3)
                    Icons.chevronDown(size: IconSize.sm, color: Palette.ink3)
                        .rotationEffect(.degrees(showEndpointEditor ? 180 : 0))
                }
                .frame(minHeight: Metrics.minTap)
            }
            .buttonStyle(PressScaleStyle())

            if showEndpointEditor {
                ListContainer {
                    fieldRow(label: "地址") {
                        TextField("https://...", text: $endpointText)
                            .font(Typo.mono(12))
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            // 键盘会盖住下方按钮，回车直接保存并测连通。
                            .submitLabel(.done)
                            .onSubmit(saveEndpoint)
                    }
                }
                HStack(spacing: 16) {
                    TextLink(text: "保存并测连通", size: 13, action: saveEndpoint)
                    TextLink(text: "旧版局域网配对", size: 13, color: Palette.ink3) {
                        dismiss()
                        store.openPairing()
                    }
                }
            }
        }
    }

    private func saveEndpoint() {
        if store.setCloudV3Endpoint(endpointText) { store.probeCloudV3Health() }
    }

    private var logoutSection: some View {
        HStack {
            TextLink(text: "退出云端登录", size: 13, color: Palette.ink3) {
                Task {
                    do {
                        try await store.disconnectCloudV3(leaving: false, discardUnsynced: false)
                    } catch CloudError.unsyncedChanges {
                        confirmDiscardLogout = true
                    } catch {
                        store.backendStatus = "退出失败：\(error.localizedDescription)"
                    }
                }
            }
            Spacer()
        }
        .padding(.top, 4)
    }

    private func fieldRow<Content: View>(label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 12) {
            Text(label)
                .font(Typo.sans(13.5))
                .foregroundStyle(Palette.ink3)
                .frame(width: 44, alignment: .leading)
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 12)
        .frame(minHeight: Metrics.minTap)
    }
}
