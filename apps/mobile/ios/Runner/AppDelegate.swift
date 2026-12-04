import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
    private let capture = LocationCapture()
    private let captureMethods: Set<String> = ["start", "status", "pause", "end", "peek", "ack", "discard"]

    func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
        GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
        let channel = FlutterMethodChannel(
            name: "field_atlas/capture",
            binaryMessenger: engineBridge.applicationRegistrar.messenger()
        )
        channel.setMethodCallHandler { [weak self] call, result in
            guard let self, self.captureMethods.contains(call.method) else {
                result(FlutterMethodNotImplemented)
                return
            }
            do {
                let arguments = call.arguments as? [String: Any] ?? [:]
                result(try self.capture.command(call.method, arguments: arguments))
            } catch CaptureError.invalidArguments {
                result(FlutterError(
                    code: "invalid_arguments", message: "The capture command or walk lease is invalid.", details: nil
                ))
            } catch {
                result(FlutterError(
                    code: "capture_unavailable", message: "Location capture is unavailable for this walk.", details: nil
                ))
            }
        }
    }
}
