import CoreLocation
import CryptoKit
import Darwin
import Foundation
import Security
import UIKit

private struct WalkBinding: Codable {
    let accountId: String
    let sessionId: String
    let deviceId: String
    let consentEpoch: Int
    let startedAt: Date
    let expiresAt: Date
    let screenOff: Bool

    init(_ arguments: [String: Any]) throws {
        guard let accountId = arguments["accountId"] as? String, !accountId.isEmpty,
              let sessionId = arguments["sessionId"] as? String, !sessionId.isEmpty,
              let deviceId = arguments["deviceId"] as? String, !deviceId.isEmpty,
              let epoch = arguments["consentEpoch"] as? Int, epoch >= 0,
              let startedAt = Self.parse(arguments["serverStartedAt"]),
              let expiresAt = Self.parse(arguments["captureExpiresAt"]),
              let screenOff = arguments["screenOff"] as? Bool,
              expiresAt > Date(), expiresAt > startedAt,
              expiresAt.timeIntervalSince(startedAt) <= 2 * 60 * 60 + 60 else {
            throw CaptureError.invalidArguments
        }
        self.accountId = accountId
        self.sessionId = sessionId
        self.deviceId = deviceId
        self.consentEpoch = epoch
        self.startedAt = startedAt
        self.expiresAt = expiresAt
        self.screenOff = screenOff
    }

    private static func parse(_ value: Any?) -> Date? {
        guard let value = value as? String else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }

    func matchesScope(_ arguments: [String: Any]) -> Bool {
        self.accountId == arguments["accountId"] as? String
            && self.sessionId == arguments["sessionId"] as? String
    }

    func isSameLease(as other: WalkBinding) -> Bool {
        accountId == other.accountId && sessionId == other.sessionId
            && deviceId == other.deviceId && consentEpoch == other.consentEpoch
            && startedAt == other.startedAt && expiresAt == other.expiresAt
            && screenOff == other.screenOff
    }
}

private struct CapturedFix: Codable {
    let seq: Int
    let capturedAt: Date
    let elapsedMs: Int64
    let lat: Double
    let lng: Double
    let horizontalAccuracyM: Double
    let segment: Int
    let mocked: Bool

    var payload: [String: Any] {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return [
            "seq": seq, "capturedAt": format.string(from: capturedAt), "elapsedMs": elapsedMs,
            "lat": lat, "lng": lng, "horizontalAccuracyM": horizontalAccuracyM,
            "source": "native", "segment": segment, "mocked": mocked,
        ]
    }
}

private struct CaptureJournal: Codable {
    let binding: WalkBinding
    var state: CaptureState = .requestingPermission
    var segment = 0
    var lastSequence = 0
    var fixes: [CapturedFix] = []
}

private enum CaptureState: String, Codable {
    case requestingPermission, findingFix, recording, weakSignal, paused, ended
    case permissionDenied, precisionRequired, permissionRevoked, interrupted, expired
    case queueFull, storageError

    var captures: Bool {
        self == .findingFix || self == .recording || self == .weakSignal
    }
}

enum CaptureError: Error {
    case invalidArguments, busy, unavailable, storage
}

private final class CaptureStorage {
    private let keyQuery: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.fieldatlas.app.location-capture",
        kSecAttrAccount as String: "journal-v1",
    ]

    private func location() throws -> URL {
        let fm = FileManager.default
        let support = try fm.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true
        )
        var folder = support.appendingPathComponent("LocationCapture", isDirectory: true)
        try fm.createDirectory(
            at: folder, withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        return folder.appendingPathComponent("journal-v1")
    }

    private func key(create: Bool) throws -> SymmetricKey {
        var query = keyQuery
        query[kSecReturnData as String] = true
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecSuccess, let data = found as? Data {
            return SymmetricKey(data: data)
        }
        guard status == errSecItemNotFound, create else { throw CaptureError.storage }
        let key = SymmetricKey(size: .bits256)
        var insert = keyQuery
        insert[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else {
            throw CaptureError.storage
        }
        return key
    }

    func load() throws -> CaptureJournal? {
        let url = try location()
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let box = try AES.GCM.SealedBox(combined: Data(contentsOf: url))
        let data = try AES.GCM.open(box, using: key(create: false))
        return try JSONDecoder().decode(CaptureJournal.self, from: data)
    }

    func save(_ journal: CaptureJournal) throws {
        let encoded = try JSONEncoder().encode(journal)
        guard let encrypted = try AES.GCM.seal(encoded, using: key(create: true)).combined else {
            throw CaptureError.storage
        }
        try encrypted.write(
            to: location(), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        )
    }

    func discard() throws {
        let status = SecItemDelete(keyQuery as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw CaptureError.storage }
        let url = try location()
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }
}

/// All calls, delegate callbacks and storage mutations run on the main thread.
final class LocationCapture: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private let storage = CaptureStorage()
    private var loaded = false
    private var journal: CaptureJournal?
    private var backgroundSession: CLBackgroundActivitySession?
    private var expiryTimer: Timer?
    private var leaseUptime: TimeInterval?
    private var leaseEndUptime: TimeInterval?
    private var lastFixUptime: TimeInterval?
    private let capacity = 1_200
    private let retention: TimeInterval = 24 * 60 * 60
    private let continuousTickSeconds: Double = {
        var timebase = mach_timebase_info_data_t()
        mach_timebase_info(&timebase)
        return Double(timebase.numer) / Double(timebase.denom) / 1_000_000_000
    }()

    private var uptime: TimeInterval { Double(mach_continuous_time()) * continuousTickSeconds }

    override init() {
        super.init()
        manager.delegate = self
        manager.activityType = .fitness
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = kCLDistanceFilterNone
        manager.pausesLocationUpdatesAutomatically = false
        NotificationCenter.default.addObserver(
            self, selector: #selector(didEnterBackground),
            name: UIApplication.didEnterBackgroundNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(didBecomeActive),
            name: UIApplication.didBecomeActiveNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(didEnterBackground),
            name: UIScene.didEnterBackgroundNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(didBecomeActive),
            name: UIScene.didActivateNotification, object: nil
        )
    }

    private func write(_ next: CaptureJournal) throws {
        do {
            try storage.save(next)
            journal = next
        } catch {
            stopSensors()
            journal?.state = .storageError
            throw CaptureError.storage
        }
    }

    private func restore() throws {
        guard !loaded else { return }
        do {
            journal = try storage.load()
            if var next = journal, next.state.captures || next.state == .requestingPermission {
                // A killed process never silently restarts a walk.
                if next.state.captures && !hasPrecisePermission {
                    next.state = .permissionRevoked
                    next.fixes.removeAll()
                } else {
                    next.state = .interrupted
                }
                try write(next)
            }
            loaded = true
        } catch {
            throw CaptureError.storage
        }
    }

    private func status() -> [String: Any] {
        [
            "state": journal?.state.rawValue ?? "idle",
            "pending": journal?.fixes.count ?? 0,
            "lastSequence": journal?.lastSequence ?? 0,
            "screenOff": journal?.binding.screenOff ?? false,
        ]
    }

    private func stopSensors() {
        expiryTimer?.invalidate()
        expiryTimer = nil
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false
        backgroundSession?.invalidate()
        backgroundSession = nil
    }

    private func stop(_ state: CaptureState, discardFixes: Bool = false) throws {
        stopSensors()
        guard var next = journal else { return }
        next.state = state
        if discardFixes { next.fixes.removeAll() }
        try write(next)
    }

    private func checkDeadlines() throws {
        guard let entry = journal else { return }
        let now = Date()
        if entry.fixes.first.map({ now.timeIntervalSince($0.capturedAt) >= retention }) == true {
            // Dropping an unacknowledged sequence terminates this queue. Never submit a gap.
            try stop(.expired, discardFixes: true)
            return
        }
        let leaseEnded = now >= entry.binding.expiresAt
            || (leaseEndUptime.map { uptime >= $0 } ?? false)
        if leaseEnded && (entry.state.captures || entry.state == .requestingPermission) {
            try stop(.expired)
        }
    }

    @objc private func didEnterBackground() {
        if journal?.binding.screenOff == false, journal?.state.captures == true {
            try? stop(.paused)
        }
    }

    @objc private func didBecomeActive() {
        try? restore()
        try? checkDeadlines()
        reevaluatePermission()
    }

    func command(_ name: String, arguments: [String: Any]) throws -> Any? {
        let accountMissing = arguments["accountId"] == nil || arguments["accountId"] is NSNull
        let sessionMissing = arguments["sessionId"] == nil || arguments["sessionId"] is NSNull
        if name == "discard", accountMissing, sessionMissing {
            // Account changes must stop capture even if the key or journal cannot be read.
            stopSensors()
            try storage.discard()
            journal = nil
            loaded = true
            return status()
        }

        try restore()
        try checkDeadlines()
        if name == "start" { return try start(WalkBinding(arguments)) }

        guard arguments["accountId"] is String, arguments["sessionId"] is String else {
            throw CaptureError.invalidArguments
        }
        guard journal?.binding.matchesScope(arguments) == true else {
            if name == "status" || name == "discard" {
                return ["state": "idle", "pending": 0, "lastSequence": 0, "screenOff": false]
            }
            if name == "peek" { return [] as [[String: Any]] }
            throw CaptureError.unavailable
        }

        switch name {
        case "status":
            reevaluatePermission()
            return status()
        case "pause":
            try stop(.paused)
        case "end":
            try stop(.ended)
        case "peek":
            reevaluatePermission()
            let limit = min(100, max(1, arguments["limit"] as? Int ?? 100))
            return journal?.fixes.prefix(limit).map(\.payload) ?? []
        case "ack":
            guard let watermark = arguments["watermark"] as? Int, var next = journal,
                  watermark >= 0, watermark <= next.lastSequence else {
                throw CaptureError.invalidArguments
            }
            next.fixes.removeAll { $0.seq <= watermark }
            try write(next)
        case "discard":
            stopSensors()
            try storage.discard()
            journal = nil
        default:
            throw CaptureError.invalidArguments
        }
        return status()
    }

    private func start(_ binding: WalkBinding) throws -> [String: Any] {
        guard UIApplication.shared.applicationState == .active else { throw CaptureError.unavailable }
        if let entry = journal, entry.binding.isSameLease(as: binding) {
            if entry.state.captures || entry.state == .requestingPermission { return status() }
            guard entry.state == .paused, leaseUptime != nil else { throw CaptureError.unavailable }
            var next = entry
            next.state = .requestingPermission
            next.segment += 1
            try write(next)
        } else {
            if let entry = journal,
               entry.state.captures || entry.state == .requestingPermission || !entry.fixes.isEmpty {
                throw CaptureError.busy
            }
            leaseUptime = uptime - Date().timeIntervalSince(binding.startedAt)
            leaseEndUptime = uptime + binding.expiresAt.timeIntervalSinceNow
            try write(CaptureJournal(binding: binding))
        }
        lastFixUptime = nil
        expiryTimer?.invalidate()
        expiryTimer = Timer.scheduledTimer(withTimeInterval: binding.expiresAt.timeIntervalSinceNow, repeats: false) { [weak self] _ in
            try? self?.checkDeadlines()
        }
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
        } else {
            reevaluatePermission()
        }
        return status()
    }

    private func reevaluatePermission() {
        guard let entry = journal else { return }
        if entry.state == .requestingPermission {
            guard manager.authorizationStatus != .notDetermined else { return }
            guard hasLocationPermission else { try? stop(.permissionDenied); return }
            guard hasPrecisePermission else { try? stop(.precisionRequired); return }
            guard UIApplication.shared.applicationState != .background else {
                try? stop(.interrupted); return
            }
            var next = entry
            next.state = .findingFix
            do {
                try write(next)
                manager.allowsBackgroundLocationUpdates = entry.binding.screenOff
                manager.showsBackgroundLocationIndicator = entry.binding.screenOff
                if entry.binding.screenOff {
                    backgroundSession = CLBackgroundActivitySession()
                }
                manager.startUpdatingLocation()
            } catch { return }
        } else if !hasPrecisePermission {
            if entry.state.captures || !entry.fixes.isEmpty {
                try? stop(.permissionRevoked, discardFixes: true)
            }
        }
    }

    private var hasLocationPermission: Bool {
        manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways
    }

    private var hasPrecisePermission: Bool {
        hasLocationPermission && manager.accuracyAuthorization == .fullAccuracy
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        reevaluatePermission()
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        for location in locations { append(location) }
    }

    private func append(_ location: CLLocation) {
        try? checkDeadlines()
        guard var next = journal, next.state.captures, let leaseUptime else { return }
        if next.fixes.count >= capacity { try? stop(.queueFull); return }

        let fixAge = Date().timeIntervalSince(location.timestamp)
        guard fixAge >= -1 && fixAge <= 30,
              location.timestamp >= next.binding.startedAt,
              location.timestamp <= next.binding.expiresAt,
              CLLocationCoordinate2DIsValid(location.coordinate),
              location.horizontalAccuracy.isFinite, location.horizontalAccuracy >= 0 else { return }
        let fixUptime = uptime - max(0, fixAge)
        let cadence: TimeInterval = location.speed >= 0 && location.speed < 0.35 ? 15 : 5
        if let previous = lastFixUptime, fixUptime - previous < cadence { return }

        let fix = CapturedFix(
            seq: next.lastSequence + 1, capturedAt: location.timestamp,
            elapsedMs: Int64(max(0, fixUptime - leaseUptime) * 1000),
            lat: location.coordinate.latitude, lng: location.coordinate.longitude,
            horizontalAccuracyM: location.horizontalAccuracy, segment: next.segment,
            mocked: location.sourceInformation?.isSimulatedBySoftware ?? false
        )
        next.fixes.append(fix)
        next.lastSequence = fix.seq
        next.state = location.horizontalAccuracy <= 25 ? .recording : .weakSignal
        if next.fixes.count == capacity {
            next.state = .queueFull
            stopSensors()
        }
        do {
            try write(next)
            lastFixUptime = fixUptime
        } catch { return }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        guard var next = journal, next.state.captures else { return }
        if (error as? CLError)?.code == .denied {
            try? stop(.permissionRevoked, discardFixes: true)
            return
        }
        next.state = .weakSignal
        try? write(next)
    }
}
