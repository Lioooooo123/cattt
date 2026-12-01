import CatttCore
import Foundation

extension AppStore {
    func connectCloudV3() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dir = support.appendingPathComponent("CatttCloudV3", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dbURL = dir.appendingPathComponent("local.sqlite")
        do {
            let bridge = try CloudV3Bridge(
                baseURL: backend.baseURL,
                databaseURL: dbURL,
                yard: world.yard3D?.web,
                slot: { [weak self] in self?.dayPhase.rawValue ?? "day" }
            )
            cloudV3 = bridge
            guard bridge.session.signedIn else {
                backendStatus = "等待云端小院登录"
                return
            }
            backendStatus = "连接云端小院中…"
            Task { @MainActor [weak self] in
                guard let self, self.cloudV3 === bridge else { return }
                do {
                    try await bridge.start()
                    self.backendStatus = "云端小院已连接"
                } catch {
                    self.backendStatus = "云端小院暂时没连上"
                }
            }
        } catch {
            backendStatus = "云端小院初始化失败"
        }
    }

    func disconnectCloudV3(leaving: Bool = false, discardUnsynced: Bool = false) async throws {
        guard let bridge = cloudV3 else { return }
        try await bridge.disconnect(leaving: leaving, discardUnsynced: discardUnsynced)
        cloudV3 = nil
        backendStatus = nil
    }
}
