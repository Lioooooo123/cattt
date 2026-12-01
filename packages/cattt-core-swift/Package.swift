// swift-tools-version: 5.9
import PackageDescription

let package = Package(name: "CatttCore", platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "CatttCore", targets: ["CatttCore"])],
    targets: [.target(name: "CatttCore"), .testTarget(name: "CatttCoreTests", dependencies: ["CatttCore"])])
