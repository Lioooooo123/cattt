import AppKit
import CatttCore
import SwiftUI
import UniformTypeIdentifiers

@MainActor public struct CloudWindow: View {
  private enum LoginMethod: String, CaseIterable {
    case devEmail = "开发邮箱 (本地)"
    case emailToken = "邮箱凭证"
    case appleToken = "Apple 凭证"
  }

  @ObservedObject private var controller: CloudSessionController
  private let deviceId: String
  private let onSwitchServerURL: ((URL) -> Void)?

  @State private var serverURLInput: String
  @State private var loginMethod: LoginMethod = .devEmail
  @State private var nickname = "成员"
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

  @State private var diaryDraft = ""
  @State private var diaryCatAllowed = true

  @State private var reminderDraft = ""
  @State private var reminderMinutes = 15
  @State private var supplementDraft = ""
  @State private var seatDestination = YardDestination.pond
  @State private var selectedWeather = Weather.sunny

  @State private var notice = ""
  @State private var exportedFileName: String?
  @State private var confirmDiscardLogout = false
  @State private var confirmLeave = false
  @State private var confirmClearLegacy = false
  @State private var busy = false

  public init(
    controller: CloudSessionController, deviceId: String,
    onSwitchServerURL: ((URL) -> Void)? = nil
  ) {
    self.controller = controller
    self.deviceId = deviceId
    self.onSwitchServerURL = onSwitchServerURL
    _serverURLInput = State(initialValue: controller.baseURL.absoluteString)
  }

  public var body: some View {
    Form {
      Section("云端服务") {
        HStack {
          TextField("服务地址", text: $serverURLInput)
            .textFieldStyle(.roundedBorder)
          if onSwitchServerURL != nil {
            Button("切换地址") { switchServer() }
          }
          Button("测连通") {
            perform {
              let status = try await controller.probeHealth()
              notice = status.ok ? "云端在线（\(status.service)）" : "云端响应异常"
            }
          }
        }
        if !controller.healthStatus.isEmpty {
          Text(controller.healthStatus).foregroundStyle(.secondary)
        }
      }

      if !controller.legacyPendingOps.isEmpty {
        Section("旧版未归属草稿恢复") {
          Text("检测到旧版缓存中有 \(controller.legacyPendingOps.count) 条未归属账号的未同步草稿，已隔离以免跨账号泄露。")
            .foregroundStyle(.secondary)
          HStack {
            Button("导出旧草稿到文件") {
              perform {
                let data = try controller.exportLegacyPendingOpsData()
                if let savedURL = try saveExportToDisk(
                  data, defaultName: "cattt-legacy-drafts-\(Self.todayKey()).json")
                {
                  notice = "已导出旧草稿到 \(savedURL.lastPathComponent)。"
                } else {
                  notice = "已取消导出旧草稿。"
                }
              }
            }
            if !confirmClearLegacy {
              Button("清除旧草稿…", role: .destructive) {
                confirmClearLegacy = true
              }
            }
          }
          if confirmClearLegacy {
            HStack {
              Text("永久删除当前检测到的 \(controller.legacyPendingOps.count) 条旧草稿（建议先导出）？")
                .foregroundStyle(.secondary)
              Button("确认永久删除", role: .destructive) {
                perform {
                  confirmClearLegacy = false
                  try controller.clearLegacyPendingOps()
                  notice = "已清除旧版未归属草稿。"
                }
              }
              Button("取消") { confirmClearLegacy = false }
            }
          }
        }
      }

      if controller.signedIn {
        Section("我的小院") {
          if let yard = controller.yard {
            VStack(alignment: .leading, spacing: 4) {
              Text("团子在「\(destinationLabel(yard.location))」· \(yard.activity) · 心情 \(yard.mood)")
              Text(
                "天气 \(weatherLabel(yard.weather)) · 水碗 \(Int(yard.waterLevel * 100))% · 在线 \(controller.onlineMembers.count) 人"
              )
              .foregroundStyle(.secondary)
            }
            HStack {
              Button("倒水") { perform { try await controller.act(.pourWater) } }
              Button("摸摸") { perform { try await controller.act(.pet) } }
              Picker("陪坐", selection: $seatDestination) {
                ForEach(YardDestination.allCases, id: \.self) { dest in
                  Text(destinationLabel(dest)).tag(dest)
                }
              }
              .labelsHidden()
              .frame(maxWidth: 110)
              Button("邀坐") { perform { try await controller.act(.inviteSeat(seatDestination)) } }
            }
            HStack {
              Picker("天气", selection: $selectedWeather) {
                Text("晴").tag(Weather.sunny)
                Text("阴").tag(Weather.cloudy)
                Text("雨").tag(Weather.rain)
              }
              .pickerStyle(.segmented)
              Button("更新天气") { perform { try await controller.act(.setWeather(selectedWeather)) } }
            }
          }
          HStack {
            Button("刷新小院") {
              perform {
                try await controller.openYard()
                syncDefaultConversation()
              }
            }
            Button("创建小院") {
              perform {
                try await controller.create()
                syncDefaultConversation()
              }
            }
            Button("邀请成员") { perform { try await controller.invite() } }
          }
          HStack {
            TextField("六位邀请码", text: $code)
            Button("加入小院") {
              perform {
                try await controller.join(code)
                code = ""
                syncDefaultConversation()
              }
            }.disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).count != 6)
          }
          if !controller.inviteCode.isEmpty {
            Text("邀请码：\(controller.inviteCode)").textSelection(.enabled)
          }
          HStack {
            Button("查看近三十天用量") { perform { try await controller.loadBilling() } }
            Button("导出个人数据到文件") {
              perform {
                let data = try await controller.exportPersonal()
                if let savedURL = try saveExportToDisk(data) {
                  exportedFileName = savedURL.lastPathComponent
                  notice = "已导出个人数据到 \(savedURL.lastPathComponent)（\(data.count) 字节）。"
                } else {
                  notice = "已取消导出。"
                }
              }
            }
          }
          if let usage = controller.usage {
            Text("今日后台剩余 \(usage.remainingBackgroundTokens) Token · 记录 \(usage.rows.count) 条")
              .foregroundStyle(.secondary)
          }
          if let file = exportedFileName {
            Text("最近已保存导出文件：\(file)").foregroundStyle(.secondary)
          }
        }

        let rooms = CloudProjection.conversations(from: controller.snapshot)
        if !rooms.isEmpty {
          Section("聊天") {
            Picker("会话", selection: $conversation) {
              ForEach(rooms, id: \.id) { room in
                Text(room.title).tag(room.id)
              }
            }
            if !activeConversation.isEmpty {
              HStack {
                if controller.hasMoreHistory(in: activeConversation) {
                  Button("加载更早消息") {
                    perform {
                      let count = try await controller.loadOlderMessages(in: activeConversation)
                      if count == 0 { notice = "已经是最早的聊天记录了。" }
                    }
                  }
                }
                if let streamingId = activeStreamingTurnId {
                  Button("停止生成") {
                    perform { try await controller.cancelTurn(streamingId) }
                  }
                }
              }
            }
            ForEach(messages) { message in
              VStack(alignment: .leading, spacing: 2) {
                HStack {
                  Text(message.senderName).font(.caption).foregroundStyle(.secondary)
                  if let label = statusLabel(for: message) {
                    Text(label).font(.caption2).foregroundStyle(.orange)
                  }
                  Spacer()
                  if message.isPending, let opId = message.clientOpId, case .failed = message.status
                  {
                    Button("重试") { perform { try await controller.retryPendingOp(opId) } }
                      .buttonStyle(.borderless)
                    Button("丢弃", role: .destructive) {
                      perform { try await controller.discardPendingOp(opId) }
                    }
                    .buttonStyle(.borderless)
                  }
                }
                Text(message.content.isEmpty ? "……" : message.content)
                  .textSelection(.enabled)
              }
            }
            HStack {
              TextField("想和团子说什么", text: $draft)
                .onSubmit { sendDraftIfPossible() }
              Button("发送") { sendDraftIfPossible() }
                .disabled(
                  activeConversation.isEmpty
                    || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
          }

          Section("日记") {
            TextField("记下今天的一件事", text: $diaryDraft)
            Toggle("允许团子阅读这条日记", isOn: $diaryCatAllowed)
            Button("保存日记") { saveDiaryDraftIfPossible() }
              .disabled(diaryDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            ForEach(diaries) { item in
              VStack(alignment: .leading, spacing: 2) {
                HStack {
                  Text(
                    "\(item.dateKey.isEmpty ? "未标日期" : item.dateKey) · \(item.isCatDiary ? "团子的日记" : (item.catAllowed ? "团子可读" : "仅自己可见"))"
                  )
                  .font(.caption)
                  .foregroundStyle(.secondary)
                  if item.isPending {
                    let pendingBadge =
                      item.failedReason?.localizedMessage
                      ?? (!item.catAllowed && item.confirmedCatAllowed == true ? "撤回待同步" : "待同步")
                    Text(pendingBadge)
                      .font(.caption2)
                      .foregroundStyle(.orange)
                  }
                  Spacer()
                  if !item.isCatDiary {
                    Button(item.catAllowed ? "撤回团子阅读" : "开放给团子") {
                      perform {
                        try await controller.updateDiaryVisibility(
                          cloudId: item.cloudId,
                          pendingOpId: item.isPending ? item.clientOpId : nil,
                          date: item.dateKey.isEmpty ? Self.todayKey() : item.dateKey,
                          content: item.content,
                          catAllowed: !item.catAllowed)
                      }
                    }
                    .buttonStyle(.borderless)
                  }
                  if item.isPending, let opId = item.clientOpId, item.failedReason != nil {
                    Button("重试") { perform { try await controller.retryPendingOp(opId) } }
                      .buttonStyle(.borderless)
                    Button("丢弃", role: .destructive) {
                      perform { try await controller.discardPendingOp(opId) }
                    }
                    .buttonStyle(.borderless)
                  }
                }
                Text(item.content).textSelection(.enabled)
              }
            }
          }

          Section("提醒与托付") {
            HStack {
              TextField("让团子稍后提醒你…", text: $reminderDraft)
              Stepper("\(reminderMinutes) 分钟后", value: $reminderMinutes, in: 1...1440, step: 5)
              Button("新建提醒") {
                perform {
                  let text = reminderDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                  guard !text.isEmpty, !activeConversation.isEmpty else { return }
                  let dueAt = Int(Date().timeIntervalSince1970 * 1000) + reminderMinutes * 60_000
                  _ = try await controller.createReminder(
                    in: activeConversation, content: text, dueAt: dueAt)
                  reminderDraft = ""
                  notice = "已记下提醒。"
                }
              }.disabled(
                activeConversation.isEmpty
                  || reminderDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            Button("刷新事项") { perform { try await controller.refreshTickets() } }
            ForEach(controller.tickets, id: \.id) { ticket in
              VStack(alignment: .leading, spacing: 4) {
                HStack {
                  Text("\(ticket.kind) · \(ticket.status)").font(.caption).foregroundStyle(.secondary)
                  Spacer()
                  if ["running", "waiting_input"].contains(ticket.status) {
                    Button("取消") { perform { try await controller.cancelTicket(ticket.id) } }
                  }
                }
                if let body = ticket.content ?? ticket.question, !body.isEmpty {
                  Text(body).textSelection(.enabled)
                }
                if ticket.status == "waiting_input" {
                  HStack {
                    TextField("补充说明", text: $supplementDraft)
                    Button("提交补充") {
                      perform {
                        let text = supplementDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !text.isEmpty else { return }
                        try await controller.supplementTicket(ticket.id, content: text)
                        supplementDraft = ""
                      }
                    }.disabled(supplementDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                  }
                }
              }
            }
          }
        }

        Section("模型设置") {
          Picker("服务商", selection: $provider) {
            ForEach(ByokProviderPreset.allCases, id: \.self) { value in
              Text(value.rawValue).tag(value)
            }
          }
          if provider == .custom {
            TextField("接口地址", text: $baseUrl)
            TextField("对话模型", text: $smart)
            TextField("快速模型", text: $fast)
          }
          SecureField("模型密钥", text: $key)
          Button("验证并保存") {
            perform {
              try await controller.configure(
                provider, key: key, verify: true,
                baseUrl: provider == .custom ? baseUrl : nil,
                smart: provider == .custom ? smart : nil, fast: provider == .custom ? fast : nil)
              key = ""
              notice = "模型密钥验证并保存成功。"
            }
          }.disabled(key.isEmpty)
          if let mask = controller.keyMask { Text("当前密钥：\(mask)").foregroundStyle(.secondary) }
        }

        Section("账号") {
          HStack {
            Button("退出登录") {
              perform {
                defer {
                  if !controller.signedIn {
                    clearSessionDrafts()
                    confirmDiscardLogout = false
                  }
                }
                do {
                  try await controller.disconnect()
                } catch CloudError.unsyncedChanges {
                  confirmDiscardLogout = true
                  notice = CloudError.unsyncedChanges.localizedMessage
                }
              }
            }
            Button("退出当前小院", role: .destructive) { confirmLeave = true }
          }
          if confirmDiscardLogout {
            Button("确认放弃未同步内容并退出", role: .destructive) {
              perform {
                defer {
                  if !controller.signedIn {
                    clearSessionDrafts()
                    confirmDiscardLogout = false
                  }
                }
                try await controller.disconnect(discardUnsynced: true)
              }
            }
          }
          if confirmLeave {
            HStack {
              Text("退出小院会销毁你的私有会话与本地缓存，建议先导出个人数据到文件。确认吗？")
                .foregroundStyle(.secondary)
              Button("确认退出小院", role: .destructive) {
                perform {
                  confirmLeave = false
                  try await controller.disconnect(leaving: true, discardUnsynced: true)
                  clearSessionDrafts()
                  notice = "已退出小院。"
                }
              }
              Button("取消") { confirmLeave = false }
            }
          }
        }
      } else {
        Section("登录小院") {
          Picker("登录方式", selection: $loginMethod) {
            ForEach(LoginMethod.allCases, id: \.self) { m in
              Text(m.rawValue).tag(m)
            }
          }
          TextField("昵称", text: $nickname)
          switch loginMethod {
          case .devEmail:
            TextField("开发测试邮箱（需服务端开启 TEST_EMAIL_LOGIN=1）", text: $devEmail)
          case .emailToken:
            SecureField("邮箱验证凭证", text: $emailToken)
          case .appleToken:
            HStack {
              Button("获取 Apple Nonce") {
                perform {
                  let challenge = try await controller.appleNonce()
                  appleNonce = challenge.nonce
                  issuedNonceHash = challenge.nonceHash
                  notice = "已获取一次性 Nonce，请用下方 Nonce Hash 向 Apple 请求授权。"
                }
              }
              if !issuedNonceHash.isEmpty {
                Text("Nonce Hash：\(issuedNonceHash)").font(.caption).textSelection(.enabled)
              }
            }
            SecureField("Apple Identity Token", text: $appleIdentityToken)
            SecureField("Nonce（内置 JWKS 校验必填）", text: $appleNonce)
          }
          Button("登录") {
            perform {
              let cred: LoginCredential
              switch loginMethod {
              case .emailToken: cred = .emailToken(emailToken)
              case .devEmail: cred = .email(devEmail.trimmingCharacters(in: .whitespacesAndNewlines))
              case .appleToken:
                let n = appleNonce.trimmingCharacters(in: .whitespacesAndNewlines)
                cred = .identityToken(appleIdentityToken, nonce: n)
              }
              let name = nickname.trimmingCharacters(in: .whitespacesAndNewlines)
              try await controller.login(
                cred, deviceId: deviceId, nickname: name.isEmpty ? "成员" : name)
              emailToken = ""
              appleIdentityToken = ""
              appleNonce = ""
              issuedNonceHash = ""
              clearSessionDrafts()
              do {
                try await controller.openYard()
                syncDefaultConversation()
              } catch CloudError.forbidden {
                notice = "登录成功，请创建新小院或输入 6 位邀请码加入。"
              }
            }
          }.disabled(!canSubmitLogin)
        }
      }
      if !notice.isEmpty {
        Text(notice).foregroundStyle(.secondary)
      }
    }
    .formStyle(.grouped)
    .disabled(busy)
    .onAppear { syncDefaultConversation() }
    .onChange(of: controller.primaryConversationId) { _, _ in syncDefaultConversation() }
  }

  private var canSubmitLogin: Bool {
    switch loginMethod {
    case .emailToken: return !emailToken.isEmpty
    case .devEmail: return devEmail.contains("@")
    case .appleToken:
      return !appleIdentityToken.isEmpty
        && !appleNonce.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
  }

  private var activeConversation: String {
    if !conversation.isEmpty, controller.snapshot?.rows["conversation"]?[conversation] != nil {
      return conversation
    }
    return controller.primaryConversationId ?? ""
  }

  private var activeStreamingTurnId: String? {
    messages.last(where: { $0.status == .streaming })?.id
  }

  private func syncDefaultConversation() {
    if conversation.isEmpty, let primary = controller.primaryConversationId {
      conversation = primary
    }
  }

  private func clearSessionDrafts() {
    draft = ""
    diaryDraft = ""
    reminderDraft = ""
    supplementDraft = ""
    code = ""
    conversation = ""
    exportedFileName = nil
  }

  private func switchServer() {
    let trimmed = serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URL(string: trimmed), let scheme = url.scheme,
      ["http", "https"].contains(scheme.lowercased())
    else {
      notice = "服务地址需以 http:// 或 https:// 开头。"
      return
    }
    let canonical = CloudEndpointKey.canonical(url)
    serverURLInput = canonical
    guard canonical != controller.endpointKey else { return }
    onSwitchServerURL?(URL(string: canonical) ?? url)
  }

  private func sendDraftIfPossible() {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    let convId = activeConversation
    guard !convId.isEmpty, !text.isEmpty else { return }
    perform {
      try await controller.queueMessage(text, in: convId)
      if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
      try await controller.syncQueued()
    }
  }

  private func saveDiaryDraftIfPossible() {
    let text = diaryDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let allow = diaryCatAllowed
    perform {
      try await controller.queueDiary(text, date: Self.todayKey(), catAllowed: allow)
      if diaryDraft.trimmingCharacters(in: .whitespacesAndNewlines) == text { diaryDraft = "" }
      try await controller.syncQueued()
      notice = "日记已保存并同步。"
    }
  }

  private func saveExportToDisk(_ data: Data, defaultName: String? = nil) throws -> URL? {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = defaultName ?? "cattt-export-\(Self.todayKey()).json"
    panel.allowedContentTypes = [.json]
    panel.canCreateDirectories = true
    guard panel.runModal() == .OK, let targetURL = panel.url else { return nil }
    try data.write(to: targetURL, options: .atomic)
    return targetURL
  }

  private var messages: [CloudProjectedMessage] {
    CloudProjection.messages(
      in: activeConversation,
      snapshot: controller.snapshot,
      stream: controller.session.stream,
      pendingOps: controller.pendingOps,
      currentUserId: controller.currentUserId)
  }

  private var diaries: [CloudProjectedDiary] {
    CloudProjection.diaries(
      snapshot: controller.snapshot,
      pendingOps: controller.pendingOps
    ).reversed()
  }

  private func statusLabel(for message: CloudProjectedMessage) -> String? {
    switch message.status {
    case .sending: return "发送中…"
    case .streaming: return "回复中…"
    case .stopped: return "已停止"
    case .failed(let err): return err?.localizedMessage ?? "未完成"
    case .sent, .done: return nil
    }
  }

  private func destinationLabel(_ dest: YardDestination) -> String {
    switch dest {
    case .house: "小屋"
    case .tree: "树荫"
    case .bed: "猫窝"
    case .grass: "草地"
    case .pond: "池塘"
    case .fence: "栅栏"
    }
  }

  private func weatherLabel(_ w: Weather) -> String {
    switch w {
    case .sunny: "晴"
    case .cloudy: "阴"
    case .rain: "雨"
    }
  }

  private static func todayKey() -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd"
    return f.string(from: Date())
  }

  private func perform(_ action: @escaping () async throws -> Void) {
    busy = true
    notice = ""
    Task {
      defer { busy = false }
      do {
        try await action()
      } catch let error as CloudError {
        notice = error.localizedMessage
      } catch {
        notice = "操作未完成：\(error.localizedDescription)"
      }
    }
  }
}
