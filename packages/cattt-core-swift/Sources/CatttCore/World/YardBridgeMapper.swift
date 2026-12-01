import Foundation

public enum YardBridgeMapper {
  public static func command(_ intent: YardIntent, slot: String = "day") -> Row {
    // projectShared accepts watch and sit. Preserve the complete cloud activity alongside the pose.
    let pose = intent.activity == "sit" ? "sit" : "watch"
    let target: Row = [
      "type": .string("intent"),
      "id": .string("cloud-\(intent.since)-\(intent.location.rawValue)-\(intent.activity)"),
      "place": .string(intent.location.rawValue), "activity": .string(pose),
    ]
    return [
      "type": .string("sharedWorld"), "intent": .object(target), "slot": .string(slot),
      "weather": .string(intent.weather.rawValue), "full": .bool(intent.waterLevel > 0),
      "activity": .string(intent.activity), "waterLevel": .number(intent.waterLevel),
      "mood": .string(intent.mood), "action": .string(intent.action),
      "companionSeat": intent.companionSeat.map {
        .object(["memberId": .string($0.memberId), "since": .int($0.since)])
      } ?? .null,
    ]
  }
}
