// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CatttCloudDesktop",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "CatttCloud", targets: ["CatttCloud"]),
        .executable(name: "CatttCloudApp", targets: ["CatttCloudApp"]),
    ],
    dependencies: [
        .package(path: "../../packages/cattt-core-swift"),
    ],
    targets: [
        .target(
            name: "CatttCloud",
            dependencies: [.product(name: "CatttCore", package: "cattt-core-swift")]
        ),
        .executableTarget(
            name: "CatttCloudApp",
            dependencies: [
                "CatttCloud",
                .product(name: "CatttCore", package: "cattt-core-swift"),
            ]
        ),
        .testTarget(
            name: "CatttCloudTests",
            dependencies: ["CatttCloud"]
        ),
    ]
)
