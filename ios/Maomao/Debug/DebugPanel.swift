#if DEBUG
import CatttCore
import SwiftUI

/// 调试入口。**只进 DEBUG 构建**，Release 里整个文件是空的。
///
/// 原型是手机右边一块常驻面板；真机上没有那块地方，所以收成右上角一枚小胶囊，
/// 点开是底部抽屉。胶囊可以收起成一个几乎看不见的小点，再点一下又出来 ——
/// 不会挡住界面，也不会找不回来。
struct DebugChip: View {
    @EnvironmentObject private var store: AppStore
    @AppStorage("debug.chipVisible") private var chipVisible = true
    @State private var showPanel = false
    @State private var compositionPreview = ProcessInfo.processInfo.arguments.contains("-yardComposition")

    var body: some View {
        ZStack(alignment: .topTrailing) {
            if showPanel {
                // 点面板以外的地方收起。透明层，不压暗画面。
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture { close() }

                DebugPanel(onDismiss: close, onProbe: { compositionPreview = false; close(); store.yardProbeVisible = true }, onComposition: { compositionPreview = true; close(); store.yardProbeVisible = true })
                    .environmentObject(store)
                    .frame(width: 272)
                    .frame(maxHeight: 520, alignment: .top)
                    .designTopInset(240)
                    .padding(.trailing, 12)
                    .transition(.opacity)
            }

            handle
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
        .fullScreenCover(isPresented: $store.yardProbeVisible) {
            if compositionPreview { YardCompositionView() } else { YardProbeView().environmentObject(store) }
        }
    }

    /// 常驻的只是一枚小点：认得出、点得到、不抢画面。长按彻底收起，再点回来。
    private var handle: some View {
        Circle()
            .fill(Palette.onSceneRail)
            .frame(width: chipVisible ? 13 : 7, height: chipVisible ? 13 : 7)
            .overlay {
                if chipVisible {
                    Circle().strokeBorder(Palette.onSceneNodeRule, lineWidth: 1)
                }
            }
            .opacity(chipVisible ? 1 : 0.45)
            .padding(11)
            .contentShape(Rectangle())
            .onTapGesture {
                if chipVisible {
                    withAnimation(.easeOut(duration: Metrics.fadeFast)) { showPanel.toggle() }
                } else {
                    chipVisible = true
                }
            }
            .onLongPressGesture {
                showPanel = false
                chipVisible = false
            }
            .padding(.trailing, 6)
            // 右上角 52 那格是「我的」头像钮、112 撞日记纸的关闭钮（2026-09-10），小点挪到右边中段：
            // 院子那里是树，纸那里是空白，聊天那里最多碰到气泡边。
            .designTopInset(200)
            .accessibilityLabel("调试面板")
    }

    private func close() {
        withAnimation(.easeOut(duration: Metrics.fadeFast)) { showPanel = false }
    }
}

/// 右侧半透明悬浮面板。原来是底部抽屉，占掉半屏；改成贴右边一块小板，
/// 后面的界面还看得见 —— 调试时要看的正是界面本身的变化。
struct DebugPanel: View {
    @EnvironmentObject private var store: AppStore
    var onDismiss: () -> Void = {}
    var onProbe: () -> Void = {}
    var onComposition: () -> Void = {}
    @State private var cloudURLText = ""
    @State private var devEmail = "a@local.test"
    @State private var devNickname = "成员A"
    @State private var inviteInput = ""
    @State private var byokProvider: ByokProviderPreset = .deepseek
    @State private var byokKey = ""
    @State private var byokBaseURL = ""
    @State private var byokSmart = ""
    @State private var byokFast = ""
    @State private var confirmCloudV3DiscardLogout = false
    @State private var confirmClearLegacyDrafts = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Button("3D 构图预览", action: onComposition)
                    .font(Typo.sans(12))
                HStack(spacing: 0) {
                    Text(debugHeaderLabel)
                        .font(Typo.mono(10))
                        .tracking(track(0.14, 10))
                        .foregroundStyle(Palette.ink4)
                    Spacer(minLength: 8)
                    Icons.close(size: 13, color: Palette.ink3)
                        .padding(4)
                        .contentShape(Rectangle())
                        .onTapGesture { onDismiss() }
                        .accessibilityLabel("关闭调试面板")
                }

                group("后端") {
                    toggle("本地模拟，不连后端", isOn: store.backend.mode == .mock) { store.setBackendMode(.mock) }
                    toggle("云端小院 (Cloud V3)", isOn: store.backend.mode == .cloudV3) { store.setBackendMode(.cloudV3) }
                    toggle("旧版本地调试", isOn: store.backend.mode == .local) { store.setBackendMode(.local) }
                    if store.backend.mode == .cloudV3 {
                        debugField("云端地址 (如 http://127.0.0.1:8787)", text: $cloudURLText)
                            .onAppear {
                                if cloudURLText.isEmpty { cloudURLText = store.backend.baseURL.absoluteString }
                            }
                            .onSubmit { applyCloudURL() }
                        action("保存地址并测连通") {
                            applyCloudURL()
                            store.probeCloudV3Health()
                        }
                        if !store.cloudV3SignedIn {
                            debugField("开发邮箱 (本地 cf dev)", text: $devEmail)
                            debugField("昵称", text: $devNickname)
                            action("开发邮箱登录") {
                                applyCloudURL()
                                store.loginCloudV3(.email(devEmail), nickname: devNickname)
                            }
                        } else {
                            if store.cloudV3Conversations.isEmpty {
                                action("创建小院") { store.createCloudV3Household() }
                                debugField("6 位邀请码", text: $inviteInput)
                                action("加入小院") { store.joinCloudV3Household(code: inviteInput) }
                            } else {
                                ForEach(store.cloudV3Conversations, id: \.id) { room in
                                    toggle("会话 · \(room.title)", isOn: store.cloudV3ConversationID == room.id) {
                                        store.switchCloudV3Conversation(room.id)
                                    }
                                }
                                action("生成 6 位邀请码") { store.inviteCloudV3() }
                                if !store.cloudV3InviteCode.isEmpty {
                                    note("邀请码：\(store.cloudV3InviteCode)")
                                }
                                Picker("模型服务商", selection: $byokProvider) {
                                    ForEach(ByokProviderPreset.allCases, id: \.self) { p in
                                        Text(p.rawValue).tag(p)
                                    }
                                }
                                .font(Typo.sans(12))
                                if byokProvider == .custom {
                                    debugField("接口地址 (https://...)", text: $byokBaseURL)
                                    debugField("对话模型 (smart)", text: $byokSmart)
                                    debugField("快速模型 (fast)", text: $byokFast)
                                }
                                SecureField("BYOK 模型密钥", text: $byokKey)
                                    .font(Typo.mono(11))
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .padding(.horizontal, 11)
                                    .frame(minHeight: 36)
                                    .background(Palette.bg, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: Metrics.radiusCard)
                                            .stroke(Palette.rule, lineWidth: 1)
                                    )
                                action("验证并保存密钥") {
                                    let k = byokKey
                                    byokKey = ""
                                    store.configureCloudV3Byok(
                                        provider: byokProvider,
                                        key: k,
                                        verify: true,
                                        baseUrl: byokProvider == .custom ? byokBaseURL : nil,
                                        smart: byokProvider == .custom ? byokSmart : nil,
                                        fast: byokProvider == .custom ? byokFast : nil
                                    )
                                }
                                if let mask = store.cloudV3KeyMask { note("当前密钥：\(mask)") }
                            }
                            action("退出云端登录") {
                                Task {
                                    do {
                                        try await store.disconnectCloudV3(leaving: false, discardUnsynced: false)
                                        confirmCloudV3DiscardLogout = false
                                    } catch CloudError.unsyncedChanges {
                                        confirmCloudV3DiscardLogout = true
                                        store.backendStatus = CloudError.unsyncedChanges.localizedMessage
                                    } catch {
                                        store.backendStatus = "退出失败：\(error.localizedDescription)"
                                    }
                                }
                            }
                            if confirmCloudV3DiscardLogout {
                                action("确认放弃未同步内容并退出") {
                                    Task {
                                        do {
                                            try await store.disconnectCloudV3(leaving: false, discardUnsynced: true)
                                            confirmCloudV3DiscardLogout = false
                                        } catch {
                                            store.backendStatus = "强制退出失败：\(error.localizedDescription)"
                                        }
                                    }
                                }
                            }
                        }
                        if store.cloudV3LegacyPendingOpsCount > 0 {
                            action("导出旧版未归属草稿（\(store.cloudV3LegacyPendingOpsCount) 条）") {
                                store.exportCloudV3LegacyPendingOps()
                            }
                            if !confirmClearLegacyDrafts {
                                action("清除旧版未归属草稿…") {
                                    confirmClearLegacyDrafts = true
                                }
                            } else {
                                note("将永久删除当前检测到的 \(store.cloudV3LegacyPendingOpsCount) 条旧草稿，建议先导出。")
                                action("确认永久删除这 \(store.cloudV3LegacyPendingOpsCount) 条旧草稿") {
                                    confirmClearLegacyDrafts = false
                                    store.clearCloudV3LegacyPendingOps()
                                }
                                action("取消清除") {
                                    confirmClearLegacyDrafts = false
                                }
                            }
                        }
                        note(store.backendStatus ?? "本机联调：在 apps/edge 运行 cf dev（.dev.vars 开 TEST_EMAIL_LOGIN=1）。")
                    } else if store.backend.isRemote {
                        TextField("开发者 token", text: $store.backend.token)
                            .font(Typo.mono(11))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit { store.connectBackend() }
                            .padding(.horizontal, 11)
                            .frame(minHeight: 36)
                            .background(Palette.bg, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                            .overlay(
                                RoundedRectangle(cornerRadius: Metrics.radiusCard)
                                    .stroke(Palette.rule, lineWidth: 1)
                            )
                        action("重新连接、拉聊天记录") { store.connectBackend() }
                        note(store.backendStatus ?? "旧版局域网调试入口。")
                    }
                }

                group("3D 院子（第 0 轮实测）") {
                    action("打开 WKWebView 院子实测页") { onProbe() }
                    note("量帧率、热状态、内存；结果存 Documents/yard-probe/。模拟器的数只能看功能，帧率以真机为准。")
                }

                group("世界") {
                    action(store.worldDepthEnabled ? "纵深：开 → 对比原版" : "纵深：关 → 开启") {
                        store.worldDepthEnabled.toggle()
                    }
                    ForEach(Array(Location.all.enumerated()), id: \.offset) { i,location in
                        action("去"+location.name) { store.interact(with:i) }
                    }
                    action(store.world.simulation.paused ? "继续世界":"暂停世界") {store.world.togglePause()}
                    action("下一帧") {store.world.stepFrame()}
                    action("固定随机种子 42") {store.world.setSeed(42)}
                    ForEach(CatAction.allCases, id: \.rawValue) { pose in
                        action("逐帧 · "+pose.rawValue) {store.world.preview(pose.rawValue)}
                    }
                    note(store.world.simulation.phase.rawValue+" / "+store.world.simulation.action)

                    action("让团子走去别处") {
                        // 随机换到另外五个地点之一，猫会走（远了跑）过去。
                        store.moveCat(to: (store.catIndex + Int.random(in: 1...5)) % Location.all.count)
                    }
                    action("镜头回到团子") { store.findCat() }
                    note("团子在\(store.catLocation.name)，你在看\(store.viewedLocation.name)" + (store.cameraFollowsCat ? "，镜头跟随中" : "，自由镜头"))
                }

                group("团子来过") {
                    action("下一条 → 读过（脚印）") { store.advanceVisit(to: .readNoComment) }
                    action("下一条 → 有留言") { store.advanceVisit(to: .commented) }
                    action("全部回到未读") {
                        for index in store.entries.indices {
                            store.entries[index].visit = .unread
                        }
                    }
                    note(visitSummary)
                }

                group("聊天") {
                    toggle("下一条发送失败", isOn: store.forceFail) { store.forceFail.toggle() }
                    toggle("下一条回复超时", isOn: store.forceTimeout) { store.forceTimeout.toggle() }
                    note(store.backend.isRemote
                         ? "这两个开关只管本地模拟。接后端时的失败态靠真的断网、停服务来看。"
                         : "打开后回主界面发一条消息，就能看到对应的失败态。")
                }

                group("提示") {
                    action("触发话题卡") {
                        store.screen = .home
                        withAnimation(.easeOut(duration: Metrics.fade)) { store.showTopicCard = true }
                        onDismiss()
                    }
                    action("信箱旗子立起来") {
                        store.hasMail = true
                        store.announce("团子往信箱里放了点东西")
                    }
                }

                group("数据") {
                    action("从零开始（走创建）") {
                        store.startOnboarding()
                        onDismiss()
                    }
                    action("重置为种子数据") {
                        store.reseed()
                        onDismiss()
                    }
                }
            }
            .padding(16)
        }
        .scrollIndicators(.hidden)
        .background(Palette.card.opacity(0.62))
        .background(.ultraThinMaterial)
        .clipShape(RoundedRectangle(cornerRadius: Metrics.radiusControl))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radiusControl)
                .stroke(Palette.rule.opacity(0.8), lineWidth: 1)
        )
        .preferredColorScheme(.light)
    }

    private var debugHeaderLabel: String {
        switch store.backend.mode {
        case .mock: return "DEBUG · MOCK"
        case .cloudV3: return "DEBUG · CLOUD V3"
        case .local: return "DEBUG · 本地"
        case .paired: return "DEBUG · 配对"
        }
    }

    private func applyCloudURL() {
        let trimmed = cloudURLText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let scheme = url.scheme, ["http", "https"].contains(scheme.lowercased()) else {
            store.backendStatus = "地址格式有误，需以 http:// 或 https:// 开头"
            return
        }
        let canonical = CloudEndpointKey.canonical(url)
        let normalized = URL(string: canonical) ?? url
        if CloudEndpointKey.canonical(store.backend.baseURL) != canonical {
            store.backend.baseURL = normalized
            cloudURLText = canonical
            store.connectBackend()
        } else {
            cloudURLText = canonical
        }
    }

    private func debugField(_ placeholder: String, text: Binding<String>) -> some View {
        TextField(placeholder, text: text)
            .font(Typo.mono(11))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .padding(.horizontal, 11)
            .frame(minHeight: 36)
            .background(Palette.bg, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radiusCard)
                    .stroke(Palette.rule, lineWidth: 1)
            )
    }

    private var visitSummary: String {
        let commented = store.entries.filter { $0.visit == .commented }.count
        let footprints = store.entries.filter { $0.visit == .readNoComment }.count
        let unread = store.entries.filter { $0.visit == .unread }.count
        return "\(commented) 条有留言 · \(footprints) 条只留脚印 · \(unread) 条未读"
    }

    // MARK: - 零件

    private func group<Content: View>(
        _ title: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title)
                .font(Typo.sans(11))
                .tracking(track(0.08, 11))
                .foregroundStyle(Palette.ink3)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func action(_ title: String, perform: @escaping () -> Void) -> some View {
        Text(title)
            .font(Typo.sans(12.5))
            .foregroundStyle(Palette.ink2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 11)
            .frame(minHeight: 36)
            .background(Palette.bg, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radiusCard)
                    .stroke(Palette.rule, lineWidth: 1)
            )
            .contentShape(Rectangle())
            .onTapGesture(perform: perform)
    }

    private func toggle(_ title: String, isOn: Bool, perform: @escaping () -> Void) -> some View {
        Text(title)
            .font(Typo.sans(12.5))
            .foregroundStyle(isOn ? Palette.accentDark : Palette.ink2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 11)
            .frame(minHeight: 36)
            .background(
                isOn ? Palette.paper : Palette.bg,
                in: RoundedRectangle(cornerRadius: Metrics.radiusCard)
            )
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radiusCard)
                    .stroke(isOn ? Palette.accent : Palette.rule, lineWidth: 1)
            )
            .contentShape(Rectangle())
            .onTapGesture(perform: perform)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(Typo.sans(11.5))
            .lineHeight(1.6, size: 11.5)
            .foregroundStyle(Palette.ink4)
            .fixedSize(horizontal: false, vertical: true)
    }
}
#endif
