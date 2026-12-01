import CatttCloud
import CatttCore
import Foundation
import SwiftUI

@main
struct CatttCloudApp: App {
  @StateObject private var controller: CloudSessionController
  private let deviceId: String

  init() {
    let envURL = ProcessInfo.processInfo.environment["CATTT_CLOUD_URL"]
    let baseURL = envURL.flatMap(URL.init(string:)) ?? URL(string: "https://api.cattt.app")!
    let support =
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      .appendingPathComponent("CatttCloud", isDirectory: true)
    try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
    let dbPath = support.appendingPathComponent("local.sqlite").path
    let defaults = UserDefaults.standard
    let idKey = "cattt.cloud.deviceId"
    let savedId = defaults.string(forKey: idKey) ?? UUID().uuidString
    defaults.set(savedId, forKey: idKey)
    deviceId = savedId
    let store = KeychainTokenStore(service: "Cattt.CloudV3.macOS", account: baseURL.absoluteString)
    let sessionController = try! CloudSessionController(
      baseURL: baseURL, path: dbPath, tokens: store)
    _controller = StateObject(wrappedValue: sessionController)
  }

  var body: some SwiftUI.Scene {
    WindowGroup("团子小院") {
      CloudWindow(controller: controller, deviceId: deviceId)
        .frame(minWidth: 460, minHeight: 540)
    }
  }
}
