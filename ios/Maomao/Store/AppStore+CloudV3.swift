import CatttCore
import UIKit
import UserNotifications

extension AppStore {
    private static let cloudV3DeviceIDKey = "maomao.cloudV3.deviceId"
    private static let cloudV3TimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f
    }()

    var cloudV3DeviceID: String {
        let defaults = UserDefaults.standard
        if let saved = defaults.string(forKey: Self.cloudV3DeviceIDKey), !saved.isEmpty {
            return saved
        }
        let created = UUID().uuidString
        defaults.set(created, forKey: Self.cloudV3DeviceIDKey)
        return created
    }

    var cloudV3SignedIn: Bool { cloudV3?.session.signedIn ?? false }

    var cloudV3Conversations: [(id: String, title: String)] {
        CloudProjection.conversations(from: cloudV3?.session.snapshot).map { ($0.id, $0.title) }
    }

    private func resetCloudV3ViewState(clearDrafts: Bool = true) {
        cloudV3ConversationID = nil
        cloudV3InviteCode = ""
        cloudV3Provider = nil
        cloudV3KeyMask = nil
        cloudV3ReportedErrors = []
        cloudV3LastProjectedDataVersion = .max
        isEnqueuingCloudV3Message = false
        isEnqueuingCloudV3Diary = false
        messages = []
        entries = []
        hasEarlierMessages = false
        remoteTurnID = nil
        isStreaming = false
        isWaiting = false
        if clearDrafts {
            draft = ""
            captureText = ""
            chatSource = nil
        }
    }

    private var cloudV3LegacyDatabaseURL: URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return support
            .appendingPathComponent("CatttCloudV3", isDirectory: true)
            .appendingPathComponent("local.sqlite")
    }

    private func detachCurrentCloudV3() {
        if let old = cloudV3 {
            cloudV3 = nil
            Task { await old.invalidate() }
        }
    }

    func connectCloudV3() {
        let previousEndpoint = cloudV3?.endpointKey
        let previousUser = cloudV3?.session.currentUserId
        let nextEndpoint = CloudEndpointKey.canonical(backend.baseURL)
        detachCurrentCloudV3()
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dir = support.appendingPathComponent("CatttCloudV3", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let slug = CloudEndpointKey.fileSlug(for: backend.baseURL)
        let dbURL = dir.appendingPathComponent("local-\(slug).sqlite")
        let legacyURL = cloudV3LegacyDatabaseURL
        cloudV3LegacyPendingOpIDs =
            (try? LocalStore.inspectUnownedLegacyPendingOps(at: legacyURL.path).map(\.clientOpId)) ?? []
        do {
            let bridge = try CloudV3Bridge(
                baseURL: backend.baseURL,
                databaseURL: dbURL,
                engine: world,
                slot: { [weak self] in self?.dayPhase.rawValue ?? "day" }
            )
            let sameSessionTarget = previousEndpoint == nextEndpoint && previousUser == bridge.session.currentUserId
            resetCloudV3ViewState(clearDrafts: !sameSessionTarget)
            bridge.onChanged = { [weak self, weak bridge] in
                guard let self, let bridge, self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
            }
            cloudV3 = bridge
            backend.accountID = bridge.session.currentUserId
            guard bridge.session.signedIn else {
                backendStatus = "等待云端小院登录"
                return
            }
            backendStatus = "连接云端小院中…"
            Task { @MainActor [weak self, weak bridge] in
                guard let self, let bridge, self.cloudV3 === bridge else { return }
                await bridge.migrateLegacyPendingOpsIfNeeded(from: legacyURL)
                self.cloudV3LegacyPendingOpIDs =
                    (try? LocalStore.inspectUnownedLegacyPendingOps(at: legacyURL.path).map(\.clientOpId)) ?? []
                guard self.cloudV3 === bridge else { return }
                do {
                    try await bridge.start()
                    guard self.cloudV3 === bridge else { return }
                    self.applyCloudV3Snapshot(from: bridge)
                    self.syncCloudV3Scene()
                    self.resolveCloudV3Push()
                    await self.syncCloudV3Push(bridge)
                    guard self.cloudV3 === bridge else { return }
                    self.fetchCloudV3ByokStatus()
                    self.backendStatus = "云端小院已连接"
                } catch CloudError.forbidden {
                    guard self.cloudV3 === bridge else { return }
                    self.backendStatus = "已登录 · 请先创建或加入小院"
                } catch let error as CloudError {
                    guard self.cloudV3 === bridge else { return }
                    self.backendStatus = error.localizedMessage
                } catch {
                    guard self.cloudV3 === bridge else { return }
                    self.backendStatus = "云端小院暂时没连上，恢复网络后会自动重连"
                }
            }
        } catch {
            resetCloudV3ViewState(clearDrafts: true)
            backendStatus = "云端小院初始化失败"
        }
    }

    func exportCloudV3LegacyPendingOps() {
        let legacyPath = cloudV3LegacyDatabaseURL.path
        do {
            let ops = try LocalStore.inspectUnownedLegacyPendingOps(at: legacyPath)
            cloudV3LegacyPendingOpIDs = ops.map(\.clientOpId)
            guard !ops.isEmpty else {
                backendStatus = "没有待导出的旧草稿"
                return
            }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(ops)
            let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            let name = "cattt-legacy-drafts-\(DiaryDay.key(for: currentDate())).json"
            let target = docs.appendingPathComponent(name)
            try data.write(to: target, options: .atomic)
            backendStatus = "已导出 \(ops.count) 条旧草稿到 Documents/\(name)"
        } catch {
            backendStatus = "导出旧草稿失败：\(error.localizedDescription)"
        }
    }

    func clearCloudV3LegacyPendingOps() {
        let legacyPath = cloudV3LegacyDatabaseURL.path
        let idsToDelete = cloudV3LegacyPendingOpIDs
        do {
            let deleted = try LocalStore.clearLegacyPendingOps(
                at: legacyPath, expectedClientOpIds: idsToDelete
            )
            cloudV3LegacyPendingOpIDs =
                (try? LocalStore.inspectUnownedLegacyPendingOps(at: legacyPath).map(\.clientOpId)) ?? []
            backendStatus = deleted > 0 ? "已清除 \(deleted) 条旧版未归属草稿" : "没有可清除的旧草稿"
        } catch {
            backendStatus = "清除旧草稿失败：\(error.localizedDescription)"
        }
    }

    func setCloudV3Endpoint(_ urlString: String) -> Bool {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              url.host != nil else {
            backendStatus = "地址格式不对，请以 https:// 或 http:// 开头"
            return false
        }
        let canonical = CloudEndpointKey.canonical(url)
        let normalized = URL(string: canonical) ?? url
        if backend.mode != .cloudV3 || CloudEndpointKey.canonical(backend.baseURL) != canonical {
            backend.mode = .cloudV3
            backend.baseURL = normalized
            connectCloudV3()
        }
        return true
    }

    func fetchCloudV3ByokStatus() {
        guard let bridge = cloudV3, bridge.session.signedIn, !bridge.session.needsHousehold else { return }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            if let status = try? await bridge.session.api.byok() {
                guard self.cloudV3 === bridge else { return }
                self.cloudV3Provider = status.provider
                self.cloudV3KeyMask = status.keyMask
            }
        }
    }

    func probeCloudV3Health() {
        if cloudV3 == nil { connectCloudV3() }
        guard let bridge = cloudV3 else { return }
        backendStatus = "检测云端连通中…"
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                let status = try await bridge.health()
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = status.ok ? "云端在线（\(status.service)）" : "云端响应异常"
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = error.localizedMessage
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "连不上 \(self.backend.baseURL.host ?? self.backend.baseURL.absoluteString)"
            }
        }
    }

    func loginCloudV3(_ credential: LoginCredential, nickname: String) {
        if cloudV3 == nil { connectCloudV3() }
        guard let bridge = cloudV3 else { return }
        resetCloudV3ViewState(clearDrafts: true)
        backendStatus = "正在登录云端小院…"
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                let trimmed = nickname.trimmingCharacters(in: .whitespacesAndNewlines)
                try await bridge.login(credential, deviceId: self.cloudV3DeviceID, nickname: trimmed.isEmpty ? "成员" : trimmed)
                guard self.cloudV3 === bridge else { return }
                self.backend.accountID = bridge.session.currentUserId
                do {
                    try await bridge.start()
                    guard self.cloudV3 === bridge else { return }
                    self.applyCloudV3Snapshot(from: bridge)
                    self.syncCloudV3Scene()
                    self.resolveCloudV3Push()
                    await self.syncCloudV3Push(bridge)
                    guard self.cloudV3 === bridge else { return }
                    self.fetchCloudV3ByokStatus()
                    self.backendStatus = "云端小院已连接"
                } catch CloudError.forbidden {
                    guard self.cloudV3 === bridge else { return }
                    self.backendStatus = "登录成功 · 请创建或加入小院"
                    await self.syncCloudV3Push(bridge)
                }
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = error.localizedMessage
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "登录失败，请检查地址和凭证"
            }
        }
    }

    func createCloudV3Household() {
        guard let bridge = cloudV3 else { return }
        backendStatus = "正在创建小院…"
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                try await bridge.createHousehold()
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
                self.syncCloudV3Scene()
                self.resolveCloudV3Push()
                await self.syncCloudV3Push(bridge)
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "小院已创建并连接"
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = error.localizedMessage
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "创建小院失败"
            }
        }
    }

    func joinCloudV3Household(code: String) {
        guard let bridge = cloudV3 else { return }
        let normalized = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard normalized.count == 6 else { backendStatus = "请输入 6 位邀请码"; return }
        backendStatus = "正在加入小院…"
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                try await bridge.joinHousehold(code: normalized)
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
                self.syncCloudV3Scene()
                self.resolveCloudV3Push()
                await self.syncCloudV3Push(bridge)
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "已加入小院"
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = error.localizedMessage
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "加入小院失败"
            }
        }
    }

    func inviteCloudV3() {
        guard let bridge = cloudV3 else { return }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                let code = try await bridge.invite()
                guard self.cloudV3 === bridge else { return }
                self.cloudV3InviteCode = code
                self.backendStatus = "邀请码：\(code)"
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = error.localizedMessage
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "生成邀请码失败"
            }
        }
    }

    func configureCloudV3Byok(
        provider: ByokProviderPreset, key: String, verify: Bool = true,
        baseUrl: String? = nil, smart: String? = nil, fast: String? = nil
    ) {
        guard let bridge = cloudV3 else { return }
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        backendStatus = verify ? "正在验证并保存模型密钥…" : "正在保存模型密钥…"
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                let mask = try await bridge.configureByok(
                    provider: provider, key: trimmed, verify: verify,
                    baseUrl: baseUrl, smart: smart, fast: fast
                )
                guard self.cloudV3 === bridge else { return }
                self.cloudV3Provider = provider.rawValue
                self.cloudV3KeyMask = mask
                self.backendStatus = "模型密钥已保存（\(mask)）"
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = error.localizedMessage
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.backendStatus = "保存模型密钥失败"
            }
        }
    }

    func switchCloudV3Conversation(_ id: String) {
        guard cloudV3ConversationID != id else { return }
        cloudV3ConversationID = id
        if let bridge = cloudV3 { applyCloudV3Snapshot(from: bridge) }
    }

    func sendCloudV3Draft(_ text: String) {
        guard !isEnqueuingCloudV3Message else { return }
        guard let bridge = cloudV3,
              let convID = cloudV3ConversationID ?? bridge.session.primaryConversationId
        else {
            flash("请先登录并加入云端小院")
            return
        }
        isEnqueuingCloudV3Message = true
        interactedThisSession = true
        cloudV3ConversationID = convID
        let clientOpID = UUID().uuidString
        Task { @MainActor [weak self, weak bridge] in
            guard let self else { return }
            guard let bridge, self.cloudV3 === bridge else {
                self.isEnqueuingCloudV3Message = false
                return
            }
            do {
                try await bridge.enqueueLocal(
                    .message(conversation: convID, content: text),
                    clientOpId: clientOpID
                )
            } catch let error as CloudError {
                self.isEnqueuingCloudV3Message = false
                self.flash(error.localizedMessage)
                return
            } catch {
                self.isEnqueuingCloudV3Message = false
                self.flash("本地写入消息失败，请重试")
                return
            }
            self.isEnqueuingCloudV3Message = false
            guard self.cloudV3 === bridge else { return }
            if self.draft.trimmed == text { self.draft = "" }
            self.chatSource = nil
            self.forceFail = false
            self.applyCloudV3Snapshot(from: bridge)
            do {
                try await bridge.syncQueued()
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
                self.flash(error.localizedMessage)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
                self.flash("暂时没发出去，联网后会自动重试")
            }
        }
    }

    func sendCloudV3Message(localID: String, text: String) {
        guard let bridge = cloudV3,
              let convID = cloudV3ConversationID ?? bridge.session.primaryConversationId
        else {
            setState(.failed, for: localID)
            flash("请先登录并加入云端小院")
            return
        }
        cloudV3ConversationID = convID
        let clientOpID: String
        if localID.hasPrefix("pending:") {
            clientOpID = String(localID.dropFirst("pending:".count))
        } else if localID.hasPrefix("u") {
            clientOpID = String(localID.dropFirst())
        } else {
            clientOpID = localID
        }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                if localID.hasPrefix("pending:") {
                    try await bridge.retryPendingOp(clientOpID)
                } else {
                    try await bridge.sendMessage(text, conversation: convID, clientOpId: clientOpID)
                }
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
                self.flash(error.localizedMessage)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.applyCloudV3Snapshot(from: bridge)
                self.flash("暂时没发出去，联网后会自动重试")
            }
        }
    }

    func stopCloudV3Streaming() {
        guard let bridge = cloudV3, let turnID = remoteTurnID else {
            isStreaming = false
            isWaiting = false
            return
        }
        isStreaming = false
        isWaiting = false
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            try? await bridge.cancelTurn(turnID)
        }
    }

    @discardableResult
    func loadEarlierCloudV3Messages() async -> Bool {
        guard let bridge = cloudV3,
              let convID = cloudV3ConversationID ?? bridge.session.primaryConversationId,
              bridge.session.hasMoreHistory(in: convID),
              !isLoadingEarlierMessages
        else { return false }
        isLoadingEarlierMessages = true
        historyLoadError = nil
        defer { isLoadingEarlierMessages = false }
        do {
            let count = try await bridge.loadOlderMessages(conversation: convID, limit: 50)
            guard cloudV3 === bridge else { return false }
            applyCloudV3Snapshot(from: bridge)
            return count > 0
        } catch {
            guard cloudV3 === bridge else { return false }
            historyLoadError = "没能加载，点此重试"
            return false
        }
    }

    func saveCloudV3Capture(text: String, catAllowed: Bool) {
        guard !isEnqueuingCloudV3Diary else { return }
        guard let bridge = cloudV3, bridge.session.signedIn else {
            flash("请先登录云端小院")
            return
        }
        if bridge.session.needsHousehold {
            flash("请先创建或加入小院再记日记")
            return
        }
        isEnqueuingCloudV3Diary = true
        let day = DiaryDay.key(for: currentDate())
        let clientOpID = UUID().uuidString
        Task { @MainActor [weak self, weak bridge] in
            guard let self else { return }
            guard let bridge, self.cloudV3 === bridge else {
                self.isEnqueuingCloudV3Diary = false
                return
            }
            do {
                try await bridge.enqueueLocal(
                    .diary(id: nil, date: day, content: text, catAllowed: catAllowed),
                    clientOpId: clientOpID
                )
            } catch let error as CloudError {
                self.isEnqueuingCloudV3Diary = false
                self.captureSaveFailed = true
                self.flash(error.localizedMessage)
                return
            } catch {
                self.isEnqueuingCloudV3Diary = false
                self.captureSaveFailed = true
                self.flash("本地保存日记失败，请重试")
                return
            }
            self.isEnqueuingCloudV3Diary = false
            guard self.cloudV3 === bridge else { return }
            self.captureSaveFailed = false
            self.selectDiaryDay(nil)
            self.isCapturing = false
            if self.captureText.trimmed == text { self.captureText = "" }
            self.flash("记下了")
            self.applyCloudV3Snapshot(from: bridge)
            do {
                try await bridge.syncQueued()
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFinished = true
                self.diarySyncFailed = false
                self.applyCloudV3Snapshot(from: bridge)
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
                self.applyCloudV3Snapshot(from: bridge)
                self.flash(error.localizedMessage)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
                self.applyCloudV3Snapshot(from: bridge)
            }
        }
    }

    func updateCloudV3DiaryVisibility(
        cloudId: String?, pendingOpId: String?, date: String, content: String, catAllowed: Bool
    ) {
        guard let bridge = cloudV3, bridge.session.signedIn else {
            flash("请先登录云端小院")
            return
        }
        if bridge.session.needsHousehold {
            flash("请先创建或加入小院")
            return
        }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                try await bridge.updateDiaryVisibility(
                    cloudId: cloudId,
                    pendingOpId: pendingOpId,
                    date: date,
                    content: content,
                    catAllowed: catAllowed
                )
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFinished = true
                self.diarySyncFailed = false
                self.applyCloudV3Snapshot(from: bridge)
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
                self.applyCloudV3Snapshot(from: bridge)
                self.flash(error.localizedMessage)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
                self.applyCloudV3Snapshot(from: bridge)
            }
        }
    }

    func saveCloudV3Diary(id: String?, date: String, content: String, catAllowed: Bool, clientOpId: String = UUID().uuidString) {
        guard let bridge = cloudV3, bridge.session.signedIn else {
            flash("请先登录云端小院")
            return
        }
        if bridge.session.needsHousehold {
            flash("请先创建或加入小院再记日记")
            return
        }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                try await bridge.saveDiary(content, id: id, date: date, catAllowed: catAllowed, clientOpId: clientOpId)
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFinished = true
                self.diarySyncFailed = false
                self.applyCloudV3Snapshot(from: bridge)
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
                self.applyCloudV3Snapshot(from: bridge)
                self.flash(error.localizedMessage)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
                self.applyCloudV3Snapshot(from: bridge)
            }
        }
    }

    func syncCloudV3Diaries() {
        guard let bridge = cloudV3, bridge.session.signedIn, !bridge.session.needsHousehold else { return }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                try await bridge.refresh()
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFinished = true
                self.diarySyncFailed = false
                self.applyCloudV3Snapshot(from: bridge)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.diarySyncFailed = true
            }
        }
    }

    func inviteCloudV3Seat(index: Int) {
        let places: [CatttCore.YardDestination] = [.house, .tree, .bed, .grass, .pond, .fence]
        guard places.indices.contains(index) else { return }
        actCloudV3Yard(.inviteSeat(places[index]))
    }

    func pourCloudV3Water() {
        guard let bridge = cloudV3, bridge.session.signedIn, !bridge.session.needsHousehold else {
            flash("请先登录并加入云端小院")
            return
        }
        guard pouring == 0 else { return }
        if filledToday {
            pouring = 0.5
            announce("碗是满的，水晃了晃")
            return
        }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            do {
                try await bridge.act(.pourWater)
                guard self.cloudV3 === bridge else { return }
                self.interactedThisSession = true
                self.bowlFilledAt = self.currentDate()
                self.savePersisted()
                self.pouring = 1
                self.announce("你给团子倒了水")
                self.conditionsClock = 1
            } catch let error as CloudError {
                guard self.cloudV3 === bridge else { return }
                self.flash(error.localizedMessage)
            } catch {
                guard self.cloudV3 === bridge else { return }
                self.flash("倒水没同步成功，请稍后再试")
            }
        }
    }

    func actCloudV3Yard(_ action: CatttCore.YardAction) {
        guard let bridge = cloudV3, bridge.session.signedIn, !bridge.session.needsHousehold else { return }
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            try? await bridge.act(action)
        }
    }

    func syncCloudV3Push(_ bridge: CloudV3Bridge) async {
        guard cloudV3 === bridge, bridge.session.signedIn else { return }
        let center = UNUserNotificationCenter.current()
        let status = await center.notificationSettings().authorizationStatus
        guard cloudV3 === bridge else { return }
        if status == .notDetermined {
            guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
        } else if status == .denied {
            _ = try? await bridge.session.api.unregisterPush()
            return
        }
        guard cloudV3 === bridge, bridge.session.signedIn else { return }
        guard let token = NotificationBridge.token else {
            UIApplication.shared.registerForRemoteNotifications()
            return
        }
        #if DEBUG
        let environment = "sandbox"
        #else
        let environment = "production"
        #endif
        _ = try? await bridge.session.api.registerPush(token: token, environment: environment, platform: "ios")
    }

    func resolveCloudV3Push() {
        guard let id = NotificationBridge.pendingCloudConversation, let bridge = cloudV3,
              bridge.session.signedIn else { return }
        Task {
            do { try await bridge.session.refresh() } catch { return }
            guard cloudV3 === bridge, NotificationBridge.pendingCloudConversation == id else { return }
            NotificationBridge.pendingCloudConversation = nil
            guard cloudV3Conversations.contains(where: { $0.id == id }) else { return }
            showsCloudV3Connect = false
            showsMe = false
            mailboxOpen = false
            switchCloudV3Conversation(id)
            screen = .chat
        }
    }

    func syncCloudV3Scene(away: Bool = false) {
        guard let bridge = cloudV3, bridge.session.signedIn, !bridge.session.needsHousehold else { return }
        let target: CatttCore.Scene = away || UIApplication.shared.applicationState != .active ? .away : (screen == .chat ? .chat : .yard)
        Task { @MainActor [weak self, weak bridge] in
            guard let self, let bridge, self.cloudV3 === bridge else { return }
            try? await bridge.setScene(target)
        }
    }

    func applyCloudV3Snapshot(from bridge: CloudV3Bridge) {
        let session = bridge.session
        let snapshot = session.snapshot
        let rooms = snapshot?.rows["conversation"] ?? [:]
        if cloudV3ConversationID == nil || rooms[cloudV3ConversationID!] == nil {
            cloudV3ConversationID = session.primaryConversationId
        }

        if let convID = cloudV3ConversationID {
            let isGroup = rooms[convID]?["kind"] == .string("group")
            let projected = CloudProjection.messages(
                in: convID,
                snapshot: snapshot,
                stream: session.stream,
                pendingOps: session.pendingOps,
                currentUserId: session.currentUserId
            )

            var activeTurnID: String?
            var streamingNow = false
            var waitingNow = false
            var mapped: [ChatMessage] = []
            for item in projected {
                let displayText = item.content
                let partnerName = (!item.isCat && isGroup && item.senderMemberId != session.currentUserId && item.senderName != "我")
                    ? item.senderName : nil
                let state: ChatMessage.State
                switch item.status {
                case .sending:
                    state = .sending
                case .sent:
                    state = .sent
                case .streaming:
                    activeTurnID = item.id
                    if displayText.isEmpty {
                        waitingNow = true
                        continue
                    }
                    streamingNow = true
                    state = .streaming
                case .stopped:
                    state = .stopped
                case .failed(let err):
                    state = item.isCat ? .timeout : .failed
                    if let err, cloudV3ReportedErrors.insert(item.id).inserted {
                        flash(err.localizedMessage)
                    }
                case .done:
                    state = .done
                }
                mapped.append(
                    ChatMessage(
                        id: item.id,
                        role: item.isCat ? .cat : .user,
                        text: displayText,
                        state: state,
                        serverID: item.isPending ? nil : item.id,
                        clientMessageID: item.clientOpId,
                        partnerName: partnerName
                    )
                )
            }
            messages = mapped
            remoteTurnID = activeTurnID
            isStreaming = streamingNow
            isWaiting = waitingNow
            hasEarlierMessages = !mapped.isEmpty && session.hasMoreHistory(in: convID)
        } else {
            messages = []
            hasEarlierMessages = false
        }

        // Only re-project diaries & rebuild DiaryReadIndex when authoritative snapshot/pendingOps changed.
        // Pure streaming text deltas (`streamVersion` only) skip diary projection completely.
        guard session.dataVersion != cloudV3LastProjectedDataVersion else { return }
        cloudV3LastProjectedDataVersion = session.dataVersion

        // Project cloud diaries + pending diary writes + cat diaries with authoritative `date_key`.
        let formatter = Self.cloudV3TimeFormatter
        let projectedDiaries = CloudProjection.diaries(
            snapshot: snapshot,
            pendingOps: session.pendingOps
        )
        entries = projectedDiaries.map { item in
            if let err = item.failedReason,
               cloudV3ReportedErrors.insert("diary:\(item.id):\(err.rawValue)").inserted {
                flash(err.localizedMessage)
            }
            let date = Date(timeIntervalSince1970: Double(item.createdAt) / 1000.0)
            var entry = DiaryEntry(
                id: item.id,
                time: formatter.string(from: date),
                kind: item.isCatDiary ? .cat : .text,
                visit: item.isCatDiary ? .commented : .unread,
                text: item.content,
                isPrivate: !item.catAllowed,
                createdAt: date,
                dayKey: item.dateKey.isEmpty ? nil : item.dateKey
            )
            entry.cloudID = item.cloudId
            entry.cloudIsPrivate = item.confirmedCatAllowed.map { !$0 }
            entry.pendingMutationID = (item.isPending && item.failedReason == nil) ? item.clientOpId : nil
            return entry
        }
    }

    func disconnectCloudV3(leaving: Bool = false, discardUnsynced: Bool = false) async throws {
        guard let bridge = cloudV3 else { return }
        defer {
            if self.cloudV3 === bridge, !bridge.session.signedIn {
                self.cloudV3 = nil
                self.backend.accountID = nil
                self.resetCloudV3ViewState(clearDrafts: true)
                self.backendStatus = nil
            }
        }
        try await bridge.disconnect(leaving: leaving, discardUnsynced: discardUnsynced)
    }
}
