import CatttCloud
import CatttCore
import Foundation
import SwiftUI

@MainActor
private final class CloudAppRootModel: ObservableObject {
  private static let urlKey = "cattt.cloud.baseURL"
  private static let idKey = "cattt.cloud.deviceId"

  @Published private(set) var controller: CloudSessionController?
  @Published private(set) var initError: String?
  let deviceId: String
  private var switchTask: Task<Void, Never>?

  init() {
    let defaults = UserDefaults.standard
    let savedId = defaults.string(forKey: Self.idKey) ?? UUID().uuidString
    defaults.set(savedId, forKey: Self.idKey)
    deviceId = savedId

    let envURL = ProcessInfo.processInfo.environment["CATTT_CLOUD_URL"].flatMap(URL.init(string:))
    let savedURL = defaults.string(forKey: Self.urlKey).flatMap(URL.init(string:))
    let initialURL = envURL ?? savedURL ?? URL(string: "http://127.0.0.1:8787")!
    openController(for: initialURL)
  }

  func switchServer(to url: URL) {
    let canonical = CloudEndpointKey.canonical(url)
    UserDefaults.standard.set(canonical, forKey: Self.urlKey)
    let target = URL(string: canonical) ?? url
    switchTask?.cancel()
    let previous = controller
    switchTask = Task { @MainActor [weak self] in
      if let previous {
        await previous.invalidate()
      }
      guard let self, !Task.isCancelled else { return }
      self.openController(for: target)
    }
  }

  private func openController(for baseURL: URL) {
    do {
      let support =
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        ?? FileManager.default.temporaryDirectory
      let dir = support.appendingPathComponent("CatttCloud", isDirectory: true)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let endpointKey = CloudEndpointKey.canonical(baseURL)
      let slug = CloudEndpointKey.fileSlug(for: baseURL)
      let dbPath = dir.appendingPathComponent("local-\(slug).sqlite").path
      let legacyPath = dir.appendingPathComponent("local.sqlite").path
      let store = KeychainTokenStore(service: "Cattt.CloudV3.macOS", account: endpointKey)
      let next = try CloudSessionController(baseURL: baseURL, path: dbPath, tokens: store)
      controller = next
      initError = nil
      Task { @MainActor in
        await next.inspectLegacyPendingOpsAsync(at: legacyPath)
        if next.signedIn {
          await next.migrateLegacyPendingOpsIfNeeded(from: legacyPath)
        }
      }
    } catch {
      controller = nil
      initError = "初始化本地缓存失败：\(error.localizedDescription)"
    }
  }
}

@main
struct CatttCloudApp: App {
  @StateObject private var root = CloudAppRootModel()

  var body: some SwiftUI.Scene {
    WindowGroup("团子小院") {
      if let controller = root.controller {
        CloudWindow(
          controller: controller, deviceId: root.deviceId,
          onSwitchServerURL: { root.switchServer(to: $0) }
        )
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
          Task { try? await controller.setScene(.away) }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
          Task { try? await controller.setScene(.yard) }
        }
        .id(controller.endpointKey)
        .frame(minWidth: 780, minHeight: 580)
      } else {
        VStack(spacing: 12) {
          Text("无法启动团子小院").font(.headline)
          Text(root.initError ?? "请检查应用权限后重试。").foregroundStyle(.secondary)
        }
        .padding(24)
        .frame(minWidth: 360, minHeight: 200)
      }
    }
    .defaultSize(width: 1040, height: 720)
  }
}
