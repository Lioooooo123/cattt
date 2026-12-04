import SwiftUI

/// 2026-09-10 起没有底部 Tab 栏：院子就是 app。聊天是场景上的「聊会儿」，
/// 日记是院子里的信箱（纸从里面抽出来），「我的」是右上角头像钮打开的系统 sheet。
struct RootView: View {
    @StateObject private var store = AppStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        rootStack
            .environmentObject(store)
            .onOpenURL { store.openPairing($0) }
            .sheet(isPresented: $store.showsPairing) { PairingView().environmentObject(store) }
            .sheet(isPresented: $store.showsCloudV3Connect) { CloudV3Sheet().environmentObject(store) }
            .sheet(isPresented: $store.showsMe) { MeView().environmentObject(store) }
            .onReceive(NotificationCenter.default.publisher(for: .pairedConnectionFailed)) { notification in
                guard store.v2Chat == nil, notification.object as? String == store.backend.storageIdentity else { return }
                store.reprobePairedHost()
            }
            .task(id: Foreground(phase: scenePhase, chat: store.v2Chat.map(ObjectIdentifier.init), mode: store.backend.mode)) {
                await runForegroundLoop()
            }
            .onChange(of: visibilityKey) { updateWorldVisibility() }
            .onChange(of: store.v2Work?.hasUnreadMail) { store.syncHomeFacts() }
            .onAppear { handleAppear() }
            // 全套令牌只有浅色一版，深色模式会把院子的地面色冲掉。
            // 例外是入夜后的聊天页与入夜后的 3D 院子主页：背景是夜空，状态栏要跟着暗以免黑字压夜空。
            .preferredColorScheme(prefersDarkStatusBar ? .dark : .light)
    }

    private var rootStack: some View {
        // 安全区从 GeometryReader 量：reader 本身留在安全区里（这样 proxy.safeAreaInsets 才是真值），
        // 再让里面的 ZStack 铺满整屏。之前 ignoresSafeArea 挂在 reader 上，量出来永远是 0。
        GeometryReader { proxy in
            ZStack {
                PageBackground().ignoresSafeArea()

                if store.world.uses3D, store.onboarding == nil, !store.yardProbeVisible {
                    YardHomeSurface()
                        .environment(\.screenInsets, proxy.safeAreaInsets)
                        .opacity(store.screen == .home ? 1 : 0.001)
                        .allowsHitTesting(store.screen == .home && !store.mailboxOpen && !store.showsMe)
                }

                if !store.yardProbeVisible {
                    screen.environment(\.screenInsets, proxy.safeAreaInsets)
                        .accessibilityHidden(store.onboarding == nil && store.mailboxOpen)
                }

                // 日记纸：从信箱里抽出来，盖在院子上。
                if store.onboarding == nil && !store.yardProbeVisible {
                    PaperSheet(
                        isOpen: store.mailboxOpen,
                        anchor: store.mailboxAnchor,
                        onDismiss: { store.closeMailbox() }
                    ) {
                        if let chat = store.v2Chat { V2SharedDiaryHeader(resources: chat.resources, catDiary: chat.catDiary) }
                        else { DiaryPaperHeader() }
                    } content: {
                        if let chat = store.v2Chat {
                            V2SharedDiaryView(resources: chat.resources, catDiary: chat.catDiary)
                                .id(ObjectIdentifier(chat))
                        } else { DiaryPaperView() }
                    }
                    .environment(\.screenInsets, proxy.safeAreaInsets)

                    // 「记一下」抽屉叠在纸上面。
                    if store.v2Chat == nil && store.isCapturing {
                        CaptureSheet()
                    }
                }

                // 行内轻提示。同一时刻最多一条。
                if let toast = store.toast {
                    VStack {
                        Spacer(minLength: 0)
                        ToastView(text: toast)
                            .padding(.bottom, 120)
                    }
                    .allowsHitTesting(false)
                    .transition(.opacity)
                }

                #if DEBUG
                DebugChip()
                    .environment(\.screenInsets, proxy.safeAreaInsets)
                #endif
            }
            // 聊天交给系统避让键盘；其它全屏页面保留各自现有的布局口径。
            .ignoresSafeArea(.container, edges: usesSystemKeyboardAvoidance ? [.top, .horizontal] : .all)
            .ignoresSafeArea(.keyboard, edges: usesSystemKeyboardAvoidance ? [] : .bottom)
        }
    }

    private struct VisibilityKey: Equatable {
        let chat: ObjectIdentifier?
        let probe: Bool
        let phase: ScenePhase
        let screen: AppStore.Screen
        let onboarding: AppStore.OnboardingStep?
        let showsMe: Bool
        let mailboxOpen: Bool
        let showsPairing: Bool
        let showsCloud: Bool
    }

    private var visibilityKey: VisibilityKey {
        VisibilityKey(
            chat: store.v2Chat.map(ObjectIdentifier.init),
            probe: store.yardProbeVisible,
            phase: scenePhase,
            screen: store.screen,
            onboarding: store.onboarding,
            showsMe: store.showsMe,
            mailboxOpen: store.mailboxOpen,
            showsPairing: store.showsPairing,
            showsCloud: store.showsCloudV3Connect
        )
    }

    private func handleAppear() {
        if store.v2Chat != nil { store.onboarding = nil }
        updateWorldVisibility()
        #if DEBUG
        if !store.yardProbeVisible { DebugScript.run(on: store) }
        #endif
    }

    private func runForegroundLoop() async {
        guard !Task.isCancelled else { return }
        if let chat = store.v2Chat {
            chat.changes.setForeground(scenePhase == .active)
            guard scenePhase == .active else { return }
            store.registeredV2PushState = nil
            while !Task.isCancelled {
                async let legacyDiary: Void = chat.resources.resumeLegacyDiary(from: PairVault.load())
                store.flushV2PairingRetirements()
                store.resolveV2LocalReminder()
                await store.resolveV2PushIntent(chat)
                await store.syncV2PushRegistration(chat)
                await legacyDiary
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                chat.changes.refresh()
            }
        } else if store.backend.isCloudV3 {
            store.syncCloudV3Scene(away: scenePhase != .active)
            guard scenePhase == .active else { return }
            store.resolveCloudV3Push()
            store.syncCloudV3Diaries()
        } else if scenePhase == .active {
            store.reprobePairedHost(foreground: true)
            store.resolveNotificationIntent()
            store.refreshInbox()
            await store.refreshFollowupNotifications()
            while !Task.isCancelled {
                store.flushV2PairingRetirements()
                store.syncDiary()
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
            }
        }
    }

    private struct Foreground: Equatable {
        let phase: ScenePhase
        let chat: ObjectIdentifier?
        let mode: BackendConfig.Mode
    }

    private var prefersDarkStatusBar: Bool {
        guard store.onboarding == nil, !store.yardProbeVisible, !store.mailboxOpen else { return false }
        if store.screen == .chat {
            return store.v2Chat == nil && ChatTone.from(store.atmosphere).isDark
        }
        if store.screen == .home && store.world.uses3D {
            let night = store.v2World?.world?.snapshot?.value.dayPhase == "night" || (store.v2World == nil && store.dayPhase.isNight)
            return night
        }
        return false
    }

    private var usesSystemKeyboardAvoidance: Bool {
        store.onboarding == nil && store.screen == .chat && !store.yardProbeVisible
    }

    private func updateWorldVisibility() {
        let occluded = store.showsMe || store.mailboxOpen || store.showsPairing || store.showsCloudV3Connect
        #if DEBUG
        store.world.yard3D?.visibilityContext = ["screen": String(describing: store.screen), "phase": String(describing: scenePhase),
                                                "onboarding": store.onboarding != nil, "occluded": occluded,
                                                "opacity": store.screen == .home ? 1.0 : 0.001]
        #endif
        let enabled = store.onboarding == nil && !store.yardProbeVisible
        let foreground = scenePhase == .active
        let homeVisible = store.screen == .home && enabled && !occluded
        store.world.setVisibility(home: homeVisible, foreground: foreground, enabled: enabled)
        if let bridge = store.v2World {
            bridge.setForeground(enabled && foreground)
            store.syncHomeFacts()
        } else if store.world.uses3D, enabled {
            store.conditionsClock = 1; store.advanceConditions(0)
            store.world.yard3D?.start(intent: store.world.intent3D.request, slot: store.dayPhase.rawValue, weather: store.weather.rawValue)
        }
        if scenePhase != .active || occluded { store.rainSound.set(on: false) }
        // 打开 App（或从后台回来）：按性格决定猫来不来门口。
        if scenePhase == .active && !store.yardProbeVisible { store.greetOnOpen() } else if scenePhase == .background { store.greetedThisSession = false }
    }

    @ViewBuilder
    private var screen: some View {
        if store.onboarding != nil && store.v2Chat == nil {
            OnboardingView()
        } else {
            switch store.screen {
            case .home: CompanionHomeView()
            case .chat:
                if let chat = store.v2Chat { V2ChatEntryView(chat: chat).id(ObjectIdentifier(chat)) }
                else { ChatView() }
            }
        }
    }
}

struct ToastView: View {
    let text: String

    var body: some View {
        Text(text)
            .font(Typo.sans(13))
            .tracking(track(0.06, 13))
            .foregroundStyle(Palette.toastText)
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .background(Palette.toastFill, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
    }
}
