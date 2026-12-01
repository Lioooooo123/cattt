// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "CatttHost", platforms: [.macOS(.v14)], products: [
    .library(name: "CatttCloud", targets: ["CatttCloud"]),
    .executable(name: "CatttCloudApp", targets: ["CatttCloudApp"]),
    .library(name: "HostCore", targets: ["HostCore"]),
    .executable(name: "CatttHost", targets: ["CatttHost"]),
    .executable(name: "CatttBunHost", targets: ["CatttBunHost"])
], dependencies: [.package(path: "../../packages/cattt-core-swift")], targets: [
    .target(name: "CatttCloud", dependencies: [.product(name: "CatttCore", package: "cattt-core-swift")]),
    .executableTarget(name: "CatttCloudApp", dependencies: ["CatttCloud", .product(name: "CatttCore", package: "cattt-core-swift")]),
    .testTarget(name: "CatttCloudTests", dependencies: ["CatttCloud"]),
    .target(name: "HostCore"), .executableTarget(name: "CatttHost", dependencies: ["HostCore"]),
             .executableTarget(name: "CatttBunHost", dependencies: ["HostCore"]),
             .testTarget(name: "HostCoreTests", dependencies: ["HostCore"])])
