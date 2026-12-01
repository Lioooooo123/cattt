import CatttCore
import SwiftUI

@MainActor public struct CloudWindow: View {
  @ObservedObject private var controller: CloudSessionController
  private let deviceId: String
  @State private var emailToken = ""
  @State private var provider = ByokProviderPreset.deepseek
  @State private var key = ""
  @State private var baseUrl = ""
  @State private var smart = ""
  @State private var fast = ""
  @State private var draft = ""
  @State private var conversation = ""
  @State private var code = ""
  @State private var notice = ""
  @State private var confirmDiscardLogout = false
  @State private var busy = false
  public init(controller: CloudSessionController, deviceId: String) {
    self.controller = controller
    self.deviceId = deviceId
  }
  public var body: some View {
    Form {
      if controller.signedIn {
        Section("我的小院") {
          Button("进入小院") { perform { try await controller.openYard() } }
          Button("创建小院") { perform { try await controller.create() } }
          TextField("六位邀请码", text: $code)
          Button("加入小院") { perform { try await controller.join(code) } }.disabled(code.count != 6)
          Button("邀请成员") { perform { try await controller.invite() } }
          if !controller.inviteCode.isEmpty { Text(controller.inviteCode).textSelection(.enabled) }
          Button("查看近三十天用量") { perform { try await controller.loadBilling() } }
          if let usage = controller.usage {
            Text("今日后台剩余 \(usage.remainingBackgroundTokens) Token")
          }
        }
        if let rooms = controller.snapshot?.rows["conversation"], !rooms.isEmpty {
          Section("聊天") {
            Picker("会话", selection: $conversation) {
              Text("选择会话").tag("")
              ForEach(rooms.keys.sorted(), id: \.self) { id in
                Text(rooms[id]?["kind"] == .string("group") ? "我们仨" : "我和团子").tag(id)
              }
            }
            if !conversation.isEmpty {
              Button("加载更早消息") {
                perform {
                  let count = try await controller.loadOlderMessages(in: conversation)
                  if count == 0 { notice = "已经是最早的聊天记录了。" }
                }
              }
            }
            ForEach(messages, id: \.id) { message in
              Text(message.content).textSelection(.enabled)
            }
            TextField("想和团子说什么", text: $draft)
            Button("发送") {
              perform {
                let write = PendingWrite.message(conversation: conversation, content: draft)
                try await controller.session.store.enqueuePendingOp(write)
                draft = ""
                try await controller.session.refresh()
              }
            }.disabled(
              conversation.isEmpty || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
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
            }
          }.disabled(key.isEmpty)
          if let mask = controller.keyMask { Text(mask) }
        }
        Button("退出登录") {
          perform {
            do {
              try await controller.disconnect()
              confirmDiscardLogout = false
            } catch CloudError.unsyncedChanges {
              confirmDiscardLogout = true
              notice = "还有未同步的消息或日记，联网后可重试，或确认放弃本地草稿并退出。"
            }
          }
        }
        if confirmDiscardLogout {
          Button("确认放弃未同步内容并退出", role: .destructive) {
            perform {
              try await controller.disconnect(discardUnsynced: true)
              confirmDiscardLogout = false
            }
          }
        }
      } else {
        Section("登录小院") {
          SecureField("邮箱验证凭证", text: $emailToken)
          Button("登录") {
            perform {
              try await controller.login(
                .emailToken(emailToken), deviceId: deviceId, nickname: "成员")
              emailToken = ""
            }
          }.disabled(emailToken.isEmpty)
        }
      }
      if !notice.isEmpty { Text(notice) }
    }.formStyle(.grouped).disabled(busy)
  }
  private struct DisplayMessage {
    let id: String, content: String, date: Int
  }
  private var messages: [DisplayMessage] {
    let rows = controller.snapshot?.rows["message"] ?? [:]
    return rows.compactMap { id, row in
      guard row["conversation_id"] == .string(conversation),
        case .string(let content) = row["content"], case .int(let date) = row["created_at"]
      else { return nil }
      let live =
        row["status"] == .string("streaming") ? controller.session.stream.turns[id]?.content : nil
      return DisplayMessage(id: id, content: live ?? content, date: date)
    }.sorted { ($0.date, $0.id) < ($1.date, $1.id) }
  }
  private func perform(_ action: @escaping () async throws -> Void) {
    busy = true
    notice = ""
    Task {
      defer { busy = false }
      do { try await action() } catch { notice = "未能完成操作，请检查网络和登录状态后重试。" }
    }
  }
}
