import AppKit
import CatttCore
import SwiftUI
import UniformTypeIdentifiers

/// macOS 轻客户端主窗口：
/// - 未登录：暖米白毛毡欢迎与登录引导（服务地址折叠在「连接设置」）
/// - 已登录未建院：双卡片「创建我的小院」/「输入 6 位邀请码加入」引导
/// - 已进入小院：NavigationSplitView 工作台（左侧导航 + 房间切换，右侧独立气泡聊天 / 日记本 / 提醒托付 / 设置）
@MainActor public struct CloudWindow: View {
  private enum LoginMethod: String, CaseIterable {
    case emailToken = "邮箱凭证"
    case appleToken = "Apple 凭证"
    case devEmail = "开发邮箱"
  }

  private enum NavSection: Hashable {
    case room(String)
    case diary
    case tickets
    case settings
  }

  @ObservedObject private var controller: CloudSessionController
  private let deviceId: String
  private let onSwitchServerURL: ((URL) -> Void)?

  @State private var selection: NavSection? = nil
  @State private var serverURLInput: String
  @State private var showServerConfig = false
  @State private var loginMethod: LoginMethod = .devEmail
  @State private var nickname = ""
  @State private var emailToken = ""
  @State private var devEmail = ""
  @State private var appleIdentityToken = ""
  @State private var appleNonce = ""
  @State private var issuedNonceHash = ""

  @State private var provider = ByokProviderPreset.deepseek
  @State private var key = ""
  @State private var baseUrl = ""
  @State private var smart = ""
  @State private var fast = ""
  @State private var draft = ""
  @State private var conversation = ""
  @State private var code = ""

  @State private var proactive: Bool?
  @State private var diaryDraft = ""
  @State private var diaryCatAllowed = true

  @State private var reminderDraft = ""
  @State private var reminderMinutes = 15
  @State private var supplementDrafts: [String: String] = [:]
  @State private var selectedWeather = Weather.sunny

  @State private var toast: MacToastState?
  @State private var toastTask: Task<Void, Never>?
  @State private var loadingActions: Set<String> = []
  @State private var exportedFileName: String?
  @State private var confirmDiscardLogout = false
  @State private var confirmLeave = false
  @State private var confirmClearLegacy = false
  @State private var copiedInvite = false
  @State private var streamScrollTask: Task<Void, Never>?

  private static let dayFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter
  }()

  public init(
    controller: CloudSessionController, deviceId: String,
    onSwitchServerURL: ((URL) -> Void)? = nil
  ) {
    self.controller = controller
    self.deviceId = deviceId
    self.onSwitchServerURL = onSwitchServerURL
    _serverURLInput = State(initialValue: controller.baseURL.absoluteString)
  }

  private var rooms: [(id: String, title: String, isGroup: Bool)] {
    controller.rooms
  }

  private var diaries: [CloudProjectedDiary] {
    controller.diaries
  }

  private var needsHouseholdOnboarding: Bool {
    controller.signedIn && (controller.needsHousehold || rooms.isEmpty)
  }

  public var body: some View {
    ZStack(alignment: .top) {
      MacPalette.bg.ignoresSafeArea()

      if !controller.signedIn {
        loginOnboardingView
      } else if needsHouseholdOnboarding {
        householdOnboardingView
      } else {
        workspaceView
      }

      if let toast {
        MacToastBanner(toast: toast) { dismissToast() }
          .padding(.top, 14)
          .transition(.move(edge: .top).combined(with: .opacity))
          .zIndex(10)
      }
    }
    .animation(.easeOut(duration: 0.2), value: toast?.id)
    .task(id: controller.endpointKey) {
      if controller.signedIn {
        await bootstrapSignedInSession()
      }
    }
    .onChange(of: controller.configuredProvider, initial: true) { _, preset in
      provider = preset ?? .deepseek
    }
    .onChange(of: controller.yard?.weather) { _, weather in
      if let weather { selectedWeather = weather }
    }
    .onChange(of: controller.primaryConversationId) { _, _ in
      syncDefaultConversation()
    }
    .onDisappear {
      toastTask?.cancel()
      streamScrollTask?.cancel()
    }
    .confirmationDialog(
      "存在尚未同步的消息或日记，确认放弃并退出？",
      isPresented: $confirmDiscardLogout,
      titleVisibility: .visible
    ) {
      Button("放弃未同步内容并退出", role: .destructive) {
        runAction("logout") {
          try await controller.disconnect(leaving: false, discardUnsynced: true)
          showToast("已退出登录。", kind: .info)
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("当前还有内容等待上传，直接退出将丢弃这些本地草稿。")
    }
    .confirmationDialog(
      "确认退出当前小院？",
      isPresented: $confirmLeave,
      titleVisibility: .visible
    ) {
      Button("先导出个人数据") {
        exportPersonalData()
      }
      Button("确认退出小院", role: .destructive) {
        runAction("leave") {
          try await controller.disconnect(leaving: true)
          showToast("已退出小院并清理本机缓存。", kind: .info)
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("退出后，你在这个小院中的私有单聊、日记和私有记忆会被立即永久删除，且无法恢复。")
    }
    .confirmationDialog(
      "确认永久删除 \(controller.legacyPendingOps.count) 条旧版未归属草稿？",
      isPresented: $confirmClearLegacy,
      titleVisibility: .visible
    ) {
      Button("先导出旧草稿") {
        exportLegacyDrafts()
      }
      Button("确认永久删除", role: .destructive) {
        runAction("clear-legacy") {
          try controller.clearLegacyPendingOps()
          showToast("已清除旧版未归属草稿。", kind: .success)
        }
      }
      Button("取消", role: .cancel) {}
    }
  }

  // MARK: - Onboarding Step 1：欢迎与登录

  private var loginOnboardingView: some View {
    centeredScroll {
      VStack(spacing: 24) {
        VStack(spacing: 10) {
          Text("养一只属于你们的猫")
            .font(MacTypo.serif(30, bold: true))
            .foregroundStyle(MacPalette.ink)
          Text("它有自己的作息、脾气和记忆。\n这里没有打卡、等级或任务，几天不来它也不会怪你。")
            .font(MacTypo.sans(14))
            .lineSpacing(3)
            .foregroundStyle(MacPalette.ink3)
            .multilineTextAlignment(.center)
        }

        if !controller.legacyPendingOps.isEmpty {
          legacyRecoveryBanner
            .frame(maxWidth: 460)
        }

        MacCard(padding: 22) {
          VStack(alignment: .leading, spacing: 16) {
            HStack {
              Text("登录云端小院")
                .font(MacTypo.serif(18, bold: true))
                .foregroundStyle(MacPalette.ink)
              Spacer()
              Picker("登录方式", selection: $loginMethod) {
                ForEach(LoginMethod.allCases, id: \.self) { m in
                  Text(m.rawValue).tag(m)
                }
              }
              .labelsHidden()
              .pickerStyle(.segmented)
              .frame(maxWidth: 250)
            }

            VStack(alignment: .leading, spacing: 6) {
              Text("怎么称呼你")
                .font(MacTypo.sans(12, weight: .medium))
                .foregroundStyle(MacPalette.ink3)
              TextField("例如：小鱼（会显示给伴侣和团子）", text: $nickname)
                .textFieldStyle(.roundedBorder)
            }

            switch loginMethod {
            case .devEmail:
              VStack(alignment: .leading, spacing: 6) {
                Text("开发邮箱")
                  .font(MacTypo.sans(12, weight: .medium))
                  .foregroundStyle(MacPalette.ink3)
                TextField("例如：a@local.test（本地 cf dev 开启 TEST_EMAIL_LOGIN=1）", text: $devEmail)
                  .textFieldStyle(.roundedBorder)
                  .onSubmit { submitLogin() }
              }
            case .emailToken:
              VStack(alignment: .leading, spacing: 6) {
                Text("邮箱登录凭证")
                  .font(MacTypo.sans(12, weight: .medium))
                  .foregroundStyle(MacPalette.ink3)
                TextField("粘贴已验证的邮箱登录凭证", text: $emailToken)
                  .textFieldStyle(.roundedBorder)
                  .onSubmit { submitLogin() }
              }
            case .appleToken:
              VStack(alignment: .leading, spacing: 10) {
                HStack {
                  MacSecondaryButton(
                    title: "获取防重放 Nonce",
                    loading: isLoading("nonce")
                  ) {
                    runAction("nonce") {
                      let issued = try await controller.appleNonce()
                      appleNonce = issued.nonce
                      issuedNonceHash = issued.nonceHash
                      showToast("已获取一次性 Nonce，请将其哈希填入 Apple 授权请求。", kind: .info)
                    }
                  }
                  if !issuedNonceHash.isEmpty {
                    Text("哈希：\(issuedNonceHash.prefix(12))…")
                      .font(MacTypo.mono(11))
                      .foregroundStyle(MacPalette.ink3)
                      .textSelection(.enabled)
                  }
                }
                TextField("Apple Identity Token", text: $appleIdentityToken)
                  .textFieldStyle(.roundedBorder)
                TextField("Nonce（可选）", text: $appleNonce)
                  .textFieldStyle(.roundedBorder)
                  .onSubmit { submitLogin() }
              }
            }

            HStack {
              Spacer()
              MacPrimaryButton(
                title: "登录并进入小院",
                loading: isLoading("login"),
                disabled: !canSubmitLogin
              ) {
                submitLogin()
              }
            }
            .padding(.top, 4)
          }
        }
        .frame(maxWidth: 460)

        serverDisclosureCard
          .frame(maxWidth: 460)
      }
    }
  }

  /// 引导页内容在窗口里垂直居中；窗口矮于内容时退回正常滚动。
  private func centeredScroll<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    let body = content()
    return GeometryReader { proxy in
      ScrollView {
        body
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 28)
          .padding(.vertical, 40)
          .frame(maxWidth: .infinity, minHeight: proxy.size.height)
      }
    }
  }

  private var canSubmitLogin: Bool {
    switch loginMethod {
    case .devEmail: return !devEmail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    case .emailToken: return !emailToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    case .appleToken: return !appleIdentityToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
  }

  private func submitLogin() {
    guard canSubmitLogin else { return }
    let trimmedName = nickname.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedName = trimmedName.isEmpty ? "成员" : trimmedName
    runAction("login") {
      switch loginMethod {
      case .devEmail:
        try await controller.login(
          .email(devEmail.trimmingCharacters(in: .whitespacesAndNewlines)),
          deviceId: deviceId, nickname: resolvedName)
      case .emailToken:
        try await controller.login(
          .emailToken(emailToken.trimmingCharacters(in: .whitespacesAndNewlines)),
          deviceId: deviceId, nickname: resolvedName)
      case .appleToken:
        let nonce = appleNonce.trimmingCharacters(in: .whitespacesAndNewlines)
        try await controller.login(
          .identityToken(
            appleIdentityToken.trimmingCharacters(in: .whitespacesAndNewlines),
            nonce: nonce.isEmpty ? nil : nonce),
          deviceId: deviceId, nickname: resolvedName)
      }
      do {
        try await controller.openYard()
        syncDefaultConversation()
        try? await controller.loadBilling()
        showToast("欢迎回来，已连接到小院。", kind: .success)
      } catch CloudError.forbidden {
        showToast("登录成功，接下来请创建或加入小院。", kind: .info)
      }
    }
  }

  // MARK: - Onboarding Step 2：创建小院 / 输入 6 位邀请码加入

  private var householdOnboardingView: some View {
    centeredScroll {
      VStack(spacing: 26) {
        VStack(spacing: 8) {
          Text("欢迎来到猫猫小院")
            .font(MacTypo.serif(28, bold: true))
            .foregroundStyle(MacPalette.ink)
          Text("可以先独自开一间小院，随时再邀请伴侣；\n也可以直接输入对方的 6 位邀请码加入。")
            .font(MacTypo.sans(14))
            .lineSpacing(3)
            .foregroundStyle(MacPalette.ink3)
            .multilineTextAlignment(.center)
        }

        HStack(alignment: .top, spacing: 18) {
          MacCard(padding: 22) {
            VStack(alignment: .leading, spacing: 14) {
              Text("创建我的小院")
                .font(MacTypo.serif(19, bold: true))
                .foregroundStyle(MacPalette.ink)
              Text("一个人也能开始。建好后会准备「我和团子」单聊和「我们仨」群聊，邀请码随时在设置里生成。")
                .font(MacTypo.sans(13))
                .foregroundStyle(MacPalette.ink3)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 8)
              MacPrimaryButton(
                title: "创建新小院",
                loading: isLoading("create-household")
              ) {
                runAction("create-household") {
                  try await controller.create()
                  syncDefaultConversation()
                  try? await controller.loadBilling()
                  showToast("小院建好啦！团子已经在院子里等你了。", kind: .success)
                }
              }
            }
            .frame(minHeight: 165)
          }

          MacCard(padding: 22) {
            VStack(alignment: .leading, spacing: 14) {
              Text("加入伴侣的小院")
                .font(MacTypo.serif(19, bold: true))
                .foregroundStyle(MacPalette.ink)
              Text("输入伴侣给你的 6 位邀请码，住进同一个小院。")
                .font(MacTypo.sans(13))
                .foregroundStyle(MacPalette.ink3)
                .fixedSize(horizontal: false, vertical: true)

              TextField("6 位邀请码（如 A1B2C3）", text: $code)
                .font(MacTypo.mono(15, weight: .medium))
                .textFieldStyle(.roundedBorder)
                .onChange(of: code) { _, newValue in
                  let cleaned = newValue.uppercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
                  let capped = String(cleaned.prefix(6))
                  if capped != newValue { code = capped }
                }
                .onSubmit { joinWithCode() }

              Spacer(minLength: 4)
              MacPrimaryButton(
                title: "加入小院",
                loading: isLoading("join-household"),
                disabled: code.count != 6
              ) {
                joinWithCode()
              }
            }
            .frame(minHeight: 165)
          }
        }
        .frame(maxWidth: 680)

        HStack(spacing: 14) {
          MacSecondaryButton(
            title: "刷新状态",
            systemImage: "arrow.clockwise",
            loading: isLoading("refresh")
          ) {
            runAction("refresh") {
              try await controller.openYard()
              syncDefaultConversation()
            }
          }
          MacSecondaryButton(title: "退出登录", destructive: true) {
            requestLogout()
          }
        }
      }
    }
  }

  private func joinWithCode() {
    guard code.count == 6 else { return }
    let submitted = code
    runAction("join-household") {
      try await controller.join(submitted)
      code = ""
      syncDefaultConversation()
      try? await controller.loadBilling()
      showToast("已成功加入小院！", kind: .success)
    }
  }

  // MARK: - 主工作台：NavigationSplitView

  private var workspaceView: some View {
    NavigationSplitView {
      sidebarView
        .navigationSplitViewColumnWidth(min: 210, ideal: 236, max: 280)
    } detail: {
      detailView
        .background(MacPalette.bg)
    }
    .onAppear { syncDefaultConversation() }
  }

  private var sidebarView: some View {
    VStack(alignment: .leading, spacing: 0) {
      // 小院顶卡
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 8) {
          Circle()
            .fill(MacPalette.switchOn)
            .frame(width: 8, height: 8)
          Text("团子小院")
            .font(MacTypo.serif(18, bold: true))
            .foregroundStyle(MacPalette.ink)
          Spacer()
          Button {
            runAction("refresh") {
              try await controller.openYard()
              syncDefaultConversation()
              showToast("小院状态已同步", kind: .success)
            }
          } label: {
            if isLoading("refresh") {
              ProgressView().controlSize(.small)
            } else {
              Image(systemName: "arrow.clockwise")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(MacPalette.ink3)
            }
          }
          .buttonStyle(.plain)
          .help("刷新小院 (⌘R)")
          .keyboardShortcut("r", modifiers: .command)
        }
        if let yard = controller.yard {
          Text(
            "\(MacLocalization.destination(yard.location)) · \(MacLocalization.weather(yard.weather)) · 在线 \(max(1, controller.onlineMembers.count)) 人"
          )
          .font(MacTypo.sans(11.5))
          .foregroundStyle(MacPalette.ink3)
        }
      }
      .padding(.horizontal, 16)
      .padding(.top, 16)
      .padding(.bottom, 12)

      Divider().overlay(MacPalette.divider)

      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          sidebarGroup("聊天空间") {
            ForEach(Array(rooms.enumerated()), id: \.element.id) { index, room in
              sidebarRow(
                title: room.title,
                systemImage: room.isGroup ? "bubble.left.and.bubble.right" : "bubble.left",
                shortcut: index + 1,
                selected: selection == .room(room.id)
              ) {
                selection = .room(room.id)
                conversation = room.id
              }
            }
          }

          sidebarGroup("日常") {
            sidebarRow(
              title: "日记本",
              systemImage: "book.closed",
              badge: diaries.isEmpty ? nil : "\(diaries.count)",
              shortcut: rooms.count + 1,
              selected: selection == .diary
            ) {
              selection = .diary
            }
            sidebarRow(
              title: "提醒与托付",
              systemImage: "clock",
              badge: openTicketCount > 0 ? "\(openTicketCount)" : nil,
              shortcut: rooms.count + 2,
              selected: selection == .tickets
            ) {
              selection = .tickets
            }
          }

          sidebarGroup("小院管理") {
            sidebarRow(
              title: "邀请与设置",
              systemImage: "slider.horizontal.3",
              badge: controller.keyMask == nil ? "未配置" : nil,
              badgeAccent: controller.keyMask == nil,
              shortcut: rooms.count + 3,
              selected: selection == .settings
            ) {
              selection = .settings
            }
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 14)
      }
    }
    .background(MacPalette.sidebar)
  }

  private func sidebarGroup<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title)
        .font(MacTypo.sans(11, weight: .medium))
        .foregroundStyle(MacPalette.ink4)
        .padding(.horizontal, 8)
        .padding(.bottom, 2)
      content()
    }
  }

  private func sidebarRow(
    title: String,
    systemImage: String,
    badge: String? = nil,
    badgeAccent: Bool = false,
    shortcut: Int? = nil,
    selected: Bool,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 9) {
        Image(systemName: systemImage)
          .font(.system(size: 13, weight: selected ? .semibold : .regular))
          .foregroundStyle(selected ? MacPalette.accent : MacPalette.ink3)
          .frame(width: 18)
        Text(title)
          .font(MacTypo.sans(13.5, weight: selected ? .semibold : .regular))
          .foregroundStyle(selected ? MacPalette.ink : MacPalette.ink2)
          .lineLimit(1)
        Spacer(minLength: 4)
        if let badge {
          Text(badge)
            .font(MacTypo.sans(11, weight: .medium))
            .monospacedDigit()
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(badgeAccent ? MacPalette.accent : MacPalette.ink3)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
              badgeAccent ? MacPalette.accentSoft : MacPalette.chip,
              in: Capsule(style: .continuous)
            )
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .background(
        selected ? MacPalette.card : Color.clear,
        in: RoundedRectangle(cornerRadius: MacMetrics.radiusSm, style: .continuous)
      )
      .shadow(color: selected ? MacPalette.shadow : .clear, radius: 4, y: 1)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .modifier(SidebarShortcut(number: shortcut))
    .help(shortcut.flatMap { $0 <= 9 ? "\(title)（⌘\($0)）" : nil } ?? title)
    .accessibilityLabel(title)
    .accessibilityValue(badge ?? "")
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  @ViewBuilder
  private var detailView: some View {
    switch selection {
    case .diary:
      diaryWorkspaceView
        .navigationTitle("日记本")
        .navigationSubtitle(diaries.isEmpty ? "" : "共 \(diaries.count) 篇")
    case .tickets:
      ticketsWorkspaceView
        .navigationTitle("提醒与托付")
        .navigationSubtitle(openTicketCount > 0 ? "\(openTicketCount) 件进行中" : "")
        .toolbar {
          ToolbarItem(placement: .primaryAction) {
            Button {
              runAction("tickets") { try await controller.refreshTickets() }
            } label: {
              Label("刷新事项", systemImage: "arrow.clockwise")
            }
            .help("刷新事项")
            .disabled(isLoading("tickets"))
          }
        }
    case .settings:
      settingsWorkspaceView
        .navigationTitle("邀请与设置")
        .navigationSubtitle("")
    case .room(let roomId):
      chatWorkspaceView(roomId: roomId)
    case nil:
      if let first = rooms.first {
        chatWorkspaceView(roomId: first.id)
      } else {
        settingsWorkspaceView
          .navigationTitle("邀请与设置")
      }
    }
  }

  private var openTicketCount: Int {
    controller.tickets.filter { Self.openTicketStatuses.contains($0.status) }.count
  }

  private static let openTicketStatuses: Set<String> = ["running", "waiting_input", "queued", "scheduled"]

  private static let reminderPresets: [(minutes: Int, label: String)] = [
    (5, "5 分钟后"), (15, "15 分钟后"), (30, "半小时后"), (60, "1 小时后"), (120, "2 小时后"), (180, "3 小时后"),
    (360, "6 小时后"), (720, "12 小时后"), (1440, "明天这个时候"),
  ]

  /// 工具栏副标题：团子此刻在哪、在做什么、心情如何，取代原来占两行的院子卡片。
  private var yardSubtitle: String {
    guard let yard = controller.yard else { return "正在同步院子里的团子…" }
    let activity = MacLocalization.activity(yard.activity)
    let mood = MacLocalization.mood(yard.mood)
    let parts = [MacLocalization.destination(yard.location), activity] + (activity.contains(mood) ? [] : ["心情\(mood)"])
    return parts.joined(separator: " · ")
  }

  // MARK: - 小院与独立气泡聊天工作区

  private func chatWorkspaceView(roomId: String) -> some View {
    let roomTitle = rooms.first(where: { $0.id == roomId })?.title ?? "我和团子"
    let messages = controller.messages(in: roomId)
    let streamingId = messages.last(where: { $0.isCat && $0.status == .streaming })?.id

    return VStack(spacing: 0) {
      // 若未配置 BYOK 密钥，温和提醒并提供一键直达（不阻断逛小院）
      if controller.keyMask == nil {
        HStack(spacing: 8) {
          Image(systemName: "key")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(MacPalette.paperInk)
          Text("还没配置对话模型密钥，配好后团子就能回你话。")
            .font(MacTypo.sans(12.5))
            .foregroundStyle(MacPalette.paperInk)
          Spacer()
          Button("去设置") { selection = .settings }
            .buttonStyle(.link)
            .font(MacTypo.sans(12.5, weight: .medium))
            .foregroundStyle(MacPalette.accent)
        }
        .padding(.horizontal, 22)
        .padding(.vertical, 8)
        .background(MacPalette.paper)
        .overlay(alignment: .bottom) {
          Rectangle().fill(MacPalette.paperRule).frame(height: 1)
        }
      }

      // 气泡消息流
      ScrollViewReader { scroller in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 0) {
            if controller.hasMoreHistory(in: roomId) && !messages.isEmpty {
              Button {
                runAction("older-\(roomId)") {
                  let count = try await controller.loadOlderMessages(in: roomId)
                  if count == 0 { showToast("已经是最早的聊天记录了。", kind: .info) }
                }
              } label: {
                HStack(spacing: 6) {
                  if isLoading("older-\(roomId)") { ProgressView().controlSize(.small) }
                  Text(isLoading("older-\(roomId)") ? "正在加载…" : "更早的消息")
                    .font(MacTypo.sans(12))
                }
                .foregroundStyle(MacPalette.ink3)
                .frame(maxWidth: .infinity, minHeight: 30)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .padding(.bottom, 8)
            }
            if messages.isEmpty {
              VStack(spacing: 10) {
                Image(systemName: "bubble.left.and.text.bubble.right")
                  .font(.system(size: 28, weight: .light))
                  .foregroundStyle(MacPalette.ink4)
                Text("还没有消息")
                  .font(MacTypo.serif(17))
                  .foregroundStyle(MacPalette.ink2)
                Text("在下方和团子说第一句话，它住在院子里，随时听你说。")
                  .font(MacTypo.sans(13))
                  .foregroundStyle(MacPalette.ink3)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 96)
            } else {
              ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                let startsGroup = index == 0 || messages[index - 1].senderName != message.senderName
                chatBubbleRow(message, showsSender: startsGroup)
                  .padding(.top, index == 0 ? 0 : (startsGroup ? 14 : 4))
                  .id(message.id)
              }
            }
          }
          .padding(.horizontal, 22)
          .padding(.vertical, 16)
        }
        .onChange(of: messages.last?.id) { _, lastId in
          if let lastId {
            withAnimation(.easeOut(duration: 0.18)) {
              scroller.scrollTo(lastId, anchor: .bottom)
            }
          }
        }
        .onChange(of: messages.last?.content) { _, _ in
          guard let lastId = messages.last?.id else { return }
          guard streamScrollTask == nil else { return }
          streamScrollTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 90_000_000)
            streamScrollTask = nil
            scroller.scrollTo(lastId, anchor: .bottom)
          }
        }
        .onAppear {
          if let lastId = messages.last?.id {
            scroller.scrollTo(lastId, anchor: .bottom)
          }
        }
      }

      Divider().overlay(MacPalette.divider)

      // 底部吸底多行输入栏：发送键收在输入框里，与 iOS 一致；↩ 发送，⌥↩ 换行。
      HStack(alignment: .bottom, spacing: 8) {
        TextField("想和团子说什么…", text: $draft, axis: .vertical)
          .lineLimit(1...5)
          .textFieldStyle(.plain)
          .font(MacTypo.sans(14))
          .foregroundStyle(MacPalette.ink)
          .padding(.vertical, 9)
          .onSubmit {
            if streamingId == nil { sendDraft(in: roomId) }
          }

        let canSend = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        Group {
          // 停止键单独成一个按钮且不挂 ⌘↩，避免回复中想发下一句时误停团子。
          if let streamingId {
            Button {
              runAction("cancel-turn") { try await controller.cancelTurn(streamingId) }
            } label: {
              composerKey("stop.fill", size: 10, enabled: true)
            }
            .help("停止生成")
            .accessibilityLabel("停止生成")
          } else {
            Button {
              sendDraft(in: roomId)
            } label: {
              composerKey("arrow.up", size: 13, enabled: canSend)
            }
            .disabled(!canSend)
            .keyboardShortcut(.return, modifiers: .command)
            .help("发送（↩）")
            .accessibilityLabel("发送")
          }
        }
        .buttonStyle(.plain)
        .padding(.bottom, 5)
      }
      .padding(.leading, 14)
      .padding(.trailing, 6)
      .background(
        MacPalette.card,
        in: RoundedRectangle(cornerRadius: MacMetrics.radiusLg, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: MacMetrics.radiusLg, style: .continuous)
          .stroke(MacPalette.rule, lineWidth: 1)
      )
      .padding(.horizontal, 20)
      .padding(.vertical, 12)
      .background(MacPalette.bg)
    }
    .navigationTitle(roomTitle)
    .navigationSubtitle(yardSubtitle)
    .toolbar { yardToolbar }
  }

  private func composerKey(_ symbol: String, size: CGFloat, enabled: Bool) -> some View {
    Image(systemName: symbol)
      .font(.system(size: size, weight: .bold))
      .foregroundStyle(MacPalette.accentInk)
      .frame(width: 26, height: 26)
      .background(MacPalette.accent, in: Circle())
      .opacity(enabled ? 1 : 0.38)
      .contentShape(Circle())
  }

  /// 院子互动收进工具栏：倒水、摸摸常驻，陪坐和天气放进「更多」菜单。
  @ToolbarContentBuilder
  private var yardToolbar: some ToolbarContent {
    ToolbarItemGroup(placement: .primaryAction) {
      Button {
        runAction("pour") {
          try await controller.act(.pourWater)
          showToast("给团子倒满水了。", kind: .success)
        }
      } label: {
        Label("倒水", systemImage: "drop")
      }
      .help(controller.yard.map { "倒水（水碗 \(Int($0.waterLevel * 100))%）" } ?? "倒水")
      .disabled(controller.yard == nil || isLoading("pour"))

      Button {
        runAction("pet") {
          try await controller.act(.pet)
          showToast("团子舒服地晃了晃尾巴。", kind: .info)
        }
      } label: {
        Label("摸摸", systemImage: "hand.raised")
      }
      .help("摸摸团子")
      .disabled(controller.yard == nil || isLoading("pet"))

      Menu {
        Menu("邀它来陪坐") {
          ForEach(YardDestination.allCases, id: \.self) { dest in
            Button(MacLocalization.destination(dest)) {
              runAction("seat") {
                try await controller.act(.inviteSeat(dest))
                showToast("已邀请团子来\(MacLocalization.destination(dest))坐一会儿。", kind: .info)
              }
            }
          }
        }
        Picker("院子天气", selection: weatherBinding) {
          ForEach([Weather.sunny, .cloudy, .rain], id: \.self) { w in
            Text(MacLocalization.weather(w)).tag(w)
          }
        }
        .pickerStyle(.inline)
      } label: {
        Label("更多", systemImage: "ellipsis.circle")
      }
      .help("陪坐与天气")
      .disabled(controller.yard == nil)
    }
  }

  /// 天气先乐观切换，失败时退回云端当前值，避免分段控件停在没生效的选项上。
  private var weatherBinding: Binding<Weather> {
    Binding(
      get: { selectedWeather },
      set: { w in
        // 上一次切换还在路上时 runAction 会直接丢弃新请求，此时不能先改显示值。
        guard !isLoading("weather"), w != selectedWeather else { return }
        let previous = selectedWeather
        selectedWeather = w
        runAction("weather") {
          do {
            try await controller.act(.setWeather(w))
          } catch {
            selectedWeather = controller.yard?.weather ?? previous
            throw error
          }
        }
      }
    )
  }

  private func chatBubbleRow(_ message: CloudProjectedMessage, showsSender: Bool) -> some View {
    let isSelf = !message.isCat && message.senderName == "我"
    let failed: CloudError? = {
      if case .failed(let err) = message.status { return err ?? .server }
      return nil
    }()
    let catFailedEmpty = message.isCat && failed != nil && message.content.isEmpty
    let thinking = message.isCat && message.content.isEmpty && message.status == .streaming
    let stoppedEmpty = message.isCat && message.content.isEmpty && message.status == .stopped

    return HStack(alignment: .top, spacing: 10) {
      if isSelf { Spacer(minLength: 80) }

      VStack(alignment: isSelf ? .trailing : .leading, spacing: 4) {
        if !isSelf && showsSender {
          Text(message.senderName)
            .font(MacTypo.sans(11.5, weight: .medium))
            .foregroundStyle(MacPalette.ink3)
            .padding(.horizontal, 4)
        }

        Group {
          if thinking {
            TypingDots()
              .frame(height: 20)
          } else {
            Text(catFailedEmpty ? "团子这次没能回话。" : (stoppedEmpty ? "这次回复已停止。" : message.content))
              .font(MacTypo.sans(14))
              .lineSpacing(4)
              .foregroundStyle(catFailedEmpty || stoppedEmpty ? MacPalette.ink3 : MacPalette.ink)
              .textSelection(.enabled)
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
          isSelf ? MacPalette.bubbleUser : MacPalette.bubbleCat,
          in: RoundedRectangle(cornerRadius: MacMetrics.radiusLg, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: MacMetrics.radiusLg, style: .continuous)
            .stroke(failed != nil ? MacPalette.accent.opacity(0.7) : MacPalette.rule.opacity(0.45), lineWidth: 1)
        )
        .macSoftShadow()
        .opacity(message.status == .sending ? 0.68 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(message.senderName)：\(thinking ? "正在想" : (catFailedEmpty ? "没能回话" : (stoppedEmpty ? "回复已停止" : message.content)))")

        if let label = statusLabel(for: message) {
          HStack(spacing: 8) {
            Text(label)
              .font(MacTypo.sans(11))
              .foregroundStyle(failed != nil ? MacPalette.accent : MacPalette.ink3)

            if message.isPending, let opId = message.clientOpId, failed != nil {
              Button("重试") {
                runAction("retry-\(opId)") { try await controller.retryPendingOp(opId) }
              }
              .buttonStyle(.link)
              .font(MacTypo.sans(11.5))
              .foregroundStyle(MacPalette.accent)

              Button("丢弃") {
                runAction("discard-\(opId)") { try await controller.discardPendingOp(opId) }
              }
              .buttonStyle(.link)
              .font(MacTypo.sans(11.5))
              .foregroundStyle(MacPalette.accent)
            }

            if let err = failed, message.isCat,
              controller.keyMask == nil || err == .byok_unauthorized || err == .byok_quota_exceeded
                || err == .model_error
            {
              Button("去配置密钥") { selection = .settings }
                .buttonStyle(.link)
                .font(MacTypo.sans(11.5))
                .foregroundStyle(MacPalette.accent)
            }
          }
          .padding(.horizontal, 4)
        }
      }
      .frame(maxWidth: 560, alignment: isSelf ? .trailing : .leading)

      if !isSelf { Spacer(minLength: 80) }
    }
  }

  // MARK: - 日记本工作区

  private var diaryWorkspaceView: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        MacCard(padding: 18) {
          VStack(alignment: .leading, spacing: 12) {
            Text("记下今天的一件事")
              .font(MacTypo.serif(16, bold: true))
              .foregroundStyle(MacPalette.ink)
            TextField("写点什么…", text: $diaryDraft, axis: .vertical)
              .lineLimit(3...6)
              .textFieldStyle(.plain)
              .font(MacTypo.sans(14))
              .padding(10)
              .background(
                MacPalette.bg,
                in: RoundedRectangle(cornerRadius: MacMetrics.radiusSm, style: .continuous)
              )
            HStack {
              Toggle("允许团子阅读这条日记", isOn: $diaryCatAllowed)
                .toggleStyle(.switch)
                .font(MacTypo.sans(13))
              Spacer()
              MacPrimaryButton(
                title: "保存日记",
                disabled: diaryDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              ) {
                saveDiaryDraftIfPossible()
              }
            }
          }
        }

        if diaries.isEmpty {
          VStack(spacing: 8) {
            Text("还没有日记记录")
              .font(MacTypo.serif(17))
              .foregroundStyle(MacPalette.ink2)
            Text("写下随手的小事，你可以逐条决定要不要给团子看。")
              .font(MacTypo.sans(13))
              .foregroundStyle(MacPalette.ink3)
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 48)
        } else {
          LazyVStack(spacing: 12) {
            ForEach(diaries) { item in
              MacCard(
                padding: 16,
                background: item.isCatDiary ? MacPalette.paper : MacPalette.card,
                border: item.isCatDiary ? MacPalette.paperRule : MacPalette.rule.opacity(0.6)
              ) {
                VStack(alignment: .leading, spacing: 8) {
                  HStack(spacing: 8) {
                    Text(item.dateKey.isEmpty ? "未标日期" : item.dateKey)
                      .font(MacTypo.mono(11.5))
                      .foregroundStyle(MacPalette.ink3)
                    Text("·")
                      .foregroundStyle(MacPalette.ink4)
                    Text(item.isCatDiary ? "团子的日记" : (item.catAllowed ? "团子可读" : "仅自己可见"))
                      .font(MacTypo.sans(12, weight: .medium))
                      .foregroundStyle(item.isCatDiary ? MacPalette.paperInk : MacPalette.ink3)

                    if item.isPending {
                      let badge =
                        item.failedReason?.localizedMessage
                        ?? (!item.catAllowed && item.confirmedCatAllowed == true ? "撤回待同步" : "待同步")
                      Text(badge)
                        .font(MacTypo.sans(11, weight: .medium))
                        .foregroundStyle(MacPalette.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(MacPalette.accentSoft, in: Capsule())
                    }

                    Spacer()

                    if !item.isCatDiary {
                      MacSecondaryButton(title: item.catAllowed ? "撤回团子阅读" : "开放给团子") {
                        runAction("diary-vis-\(item.id)") {
                          try await controller.updateDiaryVisibility(
                            cloudId: item.cloudId,
                            pendingOpId: item.isPending ? item.clientOpId : nil,
                            date: item.dateKey.isEmpty ? Self.todayKey() : item.dateKey,
                            content: item.content,
                            catAllowed: !item.catAllowed)
                        }
                      }
                    }

                    if item.isPending, let opId = item.clientOpId, item.failedReason != nil {
                      MacSecondaryButton(title: "重试") {
                        runAction("retry-\(opId)") { try await controller.retryPendingOp(opId) }
                      }
                      MacSecondaryButton(title: "丢弃", destructive: true) {
                        runAction("discard-\(opId)") { try await controller.discardPendingOp(opId) }
                      }
                    }
                  }

                  Text(item.content)
                    .font(MacTypo.sans(14))
                    .lineSpacing(4)
                    .foregroundStyle(MacPalette.ink)
                    .textSelection(.enabled)
                }
              }
            }
          }
        }
      }
      .padding(24)
    }
  }

  // MARK: - 提醒与托付工作区

  private var ticketsWorkspaceView: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        MacCard(padding: 18) {
          VStack(alignment: .leading, spacing: 12) {
            Text("和团子约个时间")
              .font(MacTypo.serif(16, bold: true))
              .foregroundStyle(MacPalette.ink)
            HStack(spacing: 10) {
              TextField("让团子稍后提醒你…", text: $reminderDraft)
                .textFieldStyle(.roundedBorder)
              Picker("提醒时间", selection: $reminderMinutes) {
                ForEach(Self.reminderPresets, id: \.minutes) { preset in
                  Text(preset.label).tag(preset.minutes)
                }
              }
              .labelsHidden()
              .fixedSize()
              MacPrimaryButton(
                title: "记下提醒",
                loading: isLoading("new-reminder"),
                disabled: activeConversation.isEmpty
                  || reminderDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              ) {
                let text = reminderDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty, !activeConversation.isEmpty else { return }
                let targetRoom = activeConversation
                let minutes = reminderMinutes
                runAction("new-reminder") {
                  let dueAt = Int(Date().timeIntervalSince1970 * 1000) + minutes * 60_000
                  _ = try await controller.createReminder(
                    in: targetRoom, content: text, dueAt: dueAt)
                  reminderDraft = ""
                  let label = Self.reminderPresets.first { $0.minutes == minutes }?.label ?? "\(minutes) 分钟后"
                  showToast("已记下提醒，\(label)团子会来叫你。", kind: .success)
                }
              }
            }
          }
        }

        if controller.tickets.isEmpty {
          VStack(spacing: 8) {
            Text("还没有进行中的约定或托付")
              .font(MacTypo.serif(17))
              .foregroundStyle(MacPalette.ink2)
            Text("约好的时间到了，团子会准时提醒你。")
              .font(MacTypo.sans(13))
              .foregroundStyle(MacPalette.ink3)
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 48)
        } else {
          LazyVStack(spacing: 12) {
            ForEach(controller.tickets, id: \.id) { ticket in
              let draftBinding = Binding<String>(
                get: { supplementDrafts[ticket.id] ?? "" },
                set: { supplementDrafts[ticket.id] = $0 }
              )
              MacCard(padding: 16) {
                VStack(alignment: .leading, spacing: 10) {
                  HStack {
                    Text(MacLocalization.ticketKind(ticket.kind))
                      .font(MacTypo.sans(12, weight: .semibold))
                      .foregroundStyle(MacPalette.ink2)
                    Text(MacLocalization.ticketStatus(ticket.status))
                      .font(MacTypo.sans(11.5, weight: .medium))
                      .foregroundStyle(
                        ticket.status == "waiting_input" ? MacPalette.accent : MacPalette.ink3
                      )
                      .padding(.horizontal, 8)
                      .padding(.vertical, 2)
                      .background(
                        ticket.status == "waiting_input" ? MacPalette.accentSoft : MacPalette.chip,
                        in: Capsule()
                      )
                    Spacer()
                    if Self.openTicketStatuses.contains(ticket.status) {
                      MacSecondaryButton(title: "取消", destructive: true) {
                        runAction("cancel-ticket-\(ticket.id)") {
                          try await controller.cancelTicket(ticket.id)
                          showToast("已取消该事项。", kind: .info)
                        }
                      }
                    }
                  }

                  if let body = ticket.content ?? ticket.question, !body.isEmpty {
                    Text(body)
                      .font(MacTypo.sans(14))
                      .foregroundStyle(MacPalette.ink)
                      .textSelection(.enabled)
                  }

                  if ticket.status == "waiting_input" {
                    HStack(spacing: 8) {
                      TextField("补充说明…", text: draftBinding)
                        .textFieldStyle(.roundedBorder)
                      MacPrimaryButton(
                        title: "提交补充",
                        loading: isLoading("sup-\(ticket.id)"),
                        disabled: draftBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                      ) {
                        let text = draftBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !text.isEmpty else { return }
                        runAction("sup-\(ticket.id)") {
                          try await controller.supplementTicket(ticket.id, content: text)
                          supplementDrafts.removeValue(forKey: ticket.id)
                          showToast("补充信息已交给团子。", kind: .success)
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      .padding(24)
    }
  }

  // MARK: - 小院、邀请与模型设置工作区

  private var settingsWorkspaceView: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        if !controller.legacyPendingOps.isEmpty {
          legacyRecoveryBanner
        }

        // 邀请伴侣
        MacCard(padding: 18) {
          VStack(alignment: .leading, spacing: 12) {
            HStack {
              VStack(alignment: .leading, spacing: 3) {
                Text("邀请伴侣一起养")
                  .font(MacTypo.serif(17, bold: true))
                  .foregroundStyle(MacPalette.ink)
                Text("生成 6 位邀请码，对方在 iOS 或 macOS 上输入即可加入你们的小院。")
                  .font(MacTypo.sans(12.5))
                  .foregroundStyle(MacPalette.ink3)
              }
              Spacer()
              MacPrimaryButton(
                title: controller.inviteCode.isEmpty ? "生成 6 位邀请码" : "重新生成",
                loading: isLoading("invite")
              ) {
                copiedInvite = false
                runAction("invite") {
                  try await controller.invite()
                  showToast("已生成新邀请码。", kind: .success)
                }
              }
            }

            if !controller.inviteCode.isEmpty {
              HStack(spacing: 12) {
                Text(controller.inviteCode)
                  .font(MacTypo.mono(22, weight: .semibold))
                  .foregroundStyle(MacPalette.ink)
                  .textSelection(.enabled)
                Spacer()
                MacSecondaryButton(
                  title: copiedInvite ? "已复制" : "复制邀请码",
                  systemImage: copiedInvite ? "checkmark" : "doc.on.doc"
                ) {
                  NSPasteboard.general.clearContents()
                  NSPasteboard.general.setString(controller.inviteCode, forType: .string)
                  copiedInvite = true
                  showToast("邀请码已复制到剪贴板。", kind: .success)
                }
              }
              .padding(.horizontal, 14)
              .padding(.vertical, 12)
              .background(
                MacPalette.paper,
                in: RoundedRectangle(cornerRadius: MacMetrics.radiusCard, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: MacMetrics.radiusCard, style: .continuous)
                  .stroke(MacPalette.paperRule, lineWidth: 1)
              )
            }
          }
        }

        MacCard(padding: 18) {
          VStack(alignment: .leading, spacing: 6) {
            Toggle("允许团子主动找我", isOn: Binding(get: { proactive == true }, set: { value in
              runAction("proactive") {
                proactive = try await controller.session.api.setProactive(value).allowProactive
              }
            }))
            .disabled(proactive == nil || isLoading("proactive"))
            Text("关闭时，说好的约定、托付和团子的日记仍会保留。")
              .font(MacTypo.sans(12.5)).foregroundStyle(MacPalette.ink3)
          }
        }
        .task(id: controller.currentUserId) {
          proactive = nil
          do {
            let value = try await controller.session.api.settings()
            if !Task.isCancelled { proactive = value.allowProactive }
          } catch { if !Task.isCancelled { showToast("主动联系设置读取失败", kind: .error) } }
        }

        // BYOK 模型配置
        MacCard(padding: 18) {
          VStack(alignment: .leading, spacing: 12) {
            HStack {
              Text("家庭模型密钥（BYOK）")
                .font(MacTypo.serif(17, bold: true))
                .foregroundStyle(MacPalette.ink)
              Spacer()
              if let mask = controller.keyMask {
                Text("已配置 · \(mask)")
                  .font(MacTypo.mono(11.5))
                  .foregroundStyle(MacPalette.switchOn)
                  .padding(.horizontal, 9)
                  .padding(.vertical, 3)
                  .background(MacPalette.chip, in: Capsule())
              } else {
                Text("未配置")
                  .font(MacTypo.sans(11.5, weight: .medium))
                  .foregroundStyle(MacPalette.accent)
                  .padding(.horizontal, 9)
                  .padding(.vertical, 3)
                  .background(MacPalette.accentSoft, in: Capsule())
              }
            }

            Text("单把密钥经信封加密保存在云端小院，自动分配 Smart（对话）与 Fast（记忆/路由）双档模型。")
              .font(MacTypo.sans(12.5))
              .foregroundStyle(MacPalette.ink3)

            HStack {
              Text("服务商")
                .font(MacTypo.sans(13))
                .foregroundStyle(MacPalette.ink2)
                .frame(width: 64, alignment: .leading)
              Picker("模型服务商", selection: $provider) {
                ForEach(ByokProviderPreset.allCases, id: \.self) { p in
                  Text(MacLocalization.provider(p)).tag(p)
                }
              }
              .labelsHidden()
              .frame(maxWidth: 220)
            }

            if provider != .deepseek {
              Text("联网查询目前只在 DeepSeek 下可用")
                .font(MacTypo.sans(12.5))
                .foregroundStyle(MacPalette.ink3)
            }

            if provider == .custom {
              TextField("兼容接口地址（如 https://api.example.com/v1）", text: $baseUrl)
                .textFieldStyle(.roundedBorder)
              HStack {
                TextField("对话模型（smart）", text: $smart).textFieldStyle(.roundedBorder)
                TextField("快速模型（fast）", text: $fast).textFieldStyle(.roundedBorder)
              }
            }

            HStack(spacing: 10) {
              SecureField("粘贴模型 API Key（保存后清空输入框）", text: $key)
                .textFieldStyle(.roundedBorder)
              MacPrimaryButton(
                title: "验证并保存",
                loading: isLoading("byok"),
                disabled: key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                  || (provider == .custom
                    && (baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                      || smart.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                      || fast.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
              ) {
                let submitted = key.trimmingCharacters(in: .whitespacesAndNewlines)
                key = ""
                runAction("byok") {
                  try await controller.configure(
                    provider,
                    key: submitted,
                    verify: true,
                    baseUrl: provider == .custom
                      ? baseUrl.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
                    smart: provider == .custom
                      ? smart.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
                    fast: provider == .custom
                      ? fast.trimmingCharacters(in: .whitespacesAndNewlines) : nil
                  )
                  showToast("模型密钥验证通过并已保存。", kind: .success)
                }
              }
            }
          }
        }

        // 用量与个人数据导出
        MacCard(padding: 18) {
          VStack(alignment: .leading, spacing: 12) {
            Text("用量与数据")
              .font(MacTypo.serif(17, bold: true))
              .foregroundStyle(MacPalette.ink)

            HStack(spacing: 10) {
              MacSecondaryButton(
                title: "刷新近 30 天用量",
                systemImage: "chart.bar",
                loading: isLoading("billing")
              ) {
                runAction("billing") {
                  try await controller.loadBilling()
                  showToast("已刷新用量账单。", kind: .info)
                }
              }
              MacSecondaryButton(
                title: "导出个人数据到文件",
                systemImage: "square.and.arrow.up",
                loading: isLoading("export")
              ) {
                exportPersonalData()
              }
            }

            if let usage = controller.usage {
              Text("今日后台剩余 \(usage.remainingBackgroundTokens) Token · 近 30 天共 \(usage.rows.count) 条调用记录")
                .font(MacTypo.sans(12.5))
                .monospacedDigit()
                .foregroundStyle(MacPalette.ink3)
            }
            if let file = exportedFileName {
              Text("最近已导出：\(file)")
                .font(MacTypo.sans(12))
                .foregroundStyle(MacPalette.ink3)
            }
          }
        }

        serverDisclosureCard

        // 账号操作
        MacCard(padding: 18) {
          HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
              Text("账号与关系")
                .font(MacTypo.serif(16, bold: true))
                .foregroundStyle(MacPalette.ink)
              Text("退出登录仅清理本机缓存；退出小院会先提醒你导出数据，并删除你的私有记录。")
                .font(MacTypo.sans(12.5))
                .foregroundStyle(MacPalette.ink3)
            }
            Spacer()
            MacSecondaryButton(title: "退出登录", loading: isLoading("logout")) {
              requestLogout()
            }
            MacSecondaryButton(title: "退出小院…", destructive: true) {
              confirmLeave = true
            }
          }
        }
      }
      .padding(24)
    }
  }

  private var legacyRecoveryBanner: some View {
    MacCard(padding: 14, background: MacPalette.paper, border: MacPalette.paperRule) {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text("发现 \(controller.legacyPendingOps.count) 条旧版未归属草稿")
            .font(MacTypo.sans(13.5, weight: .semibold))
            .foregroundStyle(MacPalette.ink)
          Text("已安全隔离，避免跨账号同步。你可以先导出备份再清理。")
            .font(MacTypo.sans(12))
            .foregroundStyle(MacPalette.ink3)
        }
        Spacer()
        MacSecondaryButton(title: "导出旧草稿") { exportLegacyDrafts() }
        MacSecondaryButton(title: "清理…", destructive: true) { confirmClearLegacy = true }
      }
    }
  }

  private var serverDisclosureCard: some View {
    MacCard(padding: 14) {
      VStack(alignment: .leading, spacing: 10) {
        Button {
          withAnimation(.easeOut(duration: 0.18)) { showServerConfig.toggle() }
        } label: {
          HStack {
            Text("云端服务连接设置")
              .font(MacTypo.sans(13, weight: .medium))
              .foregroundStyle(MacPalette.ink2)
            Spacer()
            if !controller.healthStatus.isEmpty {
              Text(controller.healthStatus)
                .font(MacTypo.sans(11.5))
                .foregroundStyle(MacPalette.ink3)
            }
            Image(systemName: showServerConfig ? "chevron.up" : "chevron.down")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(MacPalette.ink3)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if showServerConfig {
          HStack(spacing: 8) {
            TextField("云端地址（如 https://... 或 http://127.0.0.1:8787）", text: $serverURLInput)
              .font(MacTypo.mono(12))
              .textFieldStyle(.roundedBorder)
            if onSwitchServerURL != nil {
              MacSecondaryButton(title: "切换地址") { switchServer() }
            }
            MacSecondaryButton(title: "测连通", loading: isLoading("health")) {
              runAction("health") {
                let status = try await controller.probeHealth()
                showToast(status.ok ? "云端在线（\(status.service)）" : "云端响应异常", kind: status.ok ? .success : .error)
              }
            }
          }
        }
      }
    }
  }

  // MARK: - 动作辅助与非阻塞反馈

  private var activeConversation: String {
    if case .room(let id) = selection { return id }
    if !conversation.isEmpty { return conversation }
    return controller.primaryConversationId ?? ""
  }

  private func isLoading(_ key: String) -> Bool {
    loadingActions.contains(key)
  }

  private func showToast(_ message: String, kind: MacToastKind) {
    toastTask?.cancel()
    toast = MacToastState(kind: kind, message: message)
    let duration: UInt64 = kind == .error ? 5_000_000_000 : 3_200_000_000
    toastTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: duration)
      guard !Task.isCancelled else { return }
      toast = nil
    }
  }

  private func dismissToast() {
    toastTask?.cancel()
    toast = nil
  }

  private func bootstrapSignedInSession() async {
    loadingActions.insert("bootstrap")
    defer { loadingActions.remove("bootstrap") }
    do {
      try await controller.autoBootstrapIfNeeded()
      syncDefaultConversation()
      if let weather = controller.yard?.weather { selectedWeather = weather }
    } catch CloudError.forbidden {
      // 用户已登录但还没有小院，自然落入 householdOnboardingView
    } catch let err as CloudError {
      showToast(err.localizedMessage, kind: .error)
    } catch {
      showToast("云端暂时没连上，恢复网络后会自动重连。", kind: .info)
    }
  }

  private func runAction(_ id: String, _ work: @escaping () async throws -> Void) {
    guard !loadingActions.contains(id) else { return }
    loadingActions.insert(id)
    Task { @MainActor in
      defer { loadingActions.remove(id) }
      do {
        try await work()
      } catch let error as CloudError {
        showToast(error.localizedMessage, kind: .error)
      } catch {
        showToast("操作失败：\(error.localizedDescription)", kind: .error)
      }
    }
  }

  private func requestLogout() {
    runAction("logout") {
      do {
        try await controller.disconnect(leaving: false, discardUnsynced: false)
        showToast("已退出登录。", kind: .info)
      } catch CloudError.unsyncedChanges {
        confirmDiscardLogout = true
      }
    }
  }

  private func sendDraft(in roomId: String) {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !roomId.isEmpty else { return }
    runAction("send-msg") {
      try await controller.queueMessage(text, in: roomId)
      draft = ""
      try await controller.syncQueued()
    }
  }

  private func saveDiaryDraftIfPossible() {
    let text = diaryDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let allowed = diaryCatAllowed
    let day = Self.todayKey()
    runAction("save-diary") {
      try await controller.queueDiary(text, date: day, catAllowed: allowed)
      diaryDraft = ""
      try await controller.syncQueued()
      showToast("日记已保存。", kind: .success)
    }
  }

  private func exportPersonalData() {
    runAction("export") {
      let data = try await controller.exportPersonal()
      if let savedURL = try await saveExportToDiskAsync(data, defaultName: "cattt-personal-export-\(Self.todayKey()).json") {
        exportedFileName = savedURL.lastPathComponent
        showToast("已导出个人数据到 \(savedURL.lastPathComponent)。", kind: .success)
      }
    }
  }

  private func exportLegacyDrafts() {
    runAction("export-legacy") {
      let data = try controller.exportLegacyPendingOpsData()
      if let savedURL = try await saveExportToDiskAsync(data, defaultName: "cattt-legacy-drafts-\(Self.todayKey()).json") {
        showToast("已导出旧草稿到 \(savedURL.lastPathComponent)。", kind: .success)
      }
    }
  }

  private func switchServer() {
    let trimmed = serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URL(string: trimmed),
      let scheme = url.scheme?.lowercased(),
      ["http", "https"].contains(scheme),
      url.host != nil
    else {
      showToast("服务地址格式无效，请填写 http:// 或 https:// 开头的地址。", kind: .error)
      return
    }
    onSwitchServerURL?(url)
  }

  private func syncDefaultConversation() {
    if let primary = controller.primaryConversationId {
      if conversation.isEmpty || !rooms.contains(where: { $0.id == conversation }) {
        conversation = primary
      }
      if selection == nil {
        selection = .room(conversation)
      } else if case .room(let current) = selection, !rooms.contains(where: { $0.id == current }) {
        selection = .room(primary)
      }
    }
  }

  private func saveExportToDiskAsync(_ data: Data, defaultName: String) async throws -> URL? {
    let panel = NSSavePanel()
    panel.allowedContentTypes = [.json]
    panel.canCreateDirectories = true
    panel.nameFieldStringValue = defaultName
    let response = await panel.begin()
    guard response == .OK, let url = panel.url else { return nil }
    try await Task.detached(priority: .userInitiated) {
      try data.write(to: url, options: .atomic)
    }.value
    return url
  }

  private func statusLabel(for message: CloudProjectedMessage) -> String? {
    switch message.status {
    case .sending: return "发送中…"
    case .streaming: return "回复中…"
    case .stopped: return "已停止"
    case .failed(let error):
      if let error { return error.localizedMessage }
      if message.isCat { return controller.keyMask == nil ? "还没配置模型密钥" : "回复失败" }
      return "发送失败"
    case .sent, .done: return nil
    }
  }

  private static func todayKey() -> String {
    dayFormatter.string(from: Date())
  }
}

/// 侧栏前九项绑定 ⌘1…⌘9，与系统邮件、备忘录的侧栏切换习惯一致。
private struct SidebarShortcut: ViewModifier {
  let number: Int?

  func body(content: Content) -> some View {
    if let number, (1...9).contains(number) {
      content.keyboardShortcut(KeyEquivalent(Character(String(number))), modifiers: .command)
    } else {
      content
    }
  }
}
