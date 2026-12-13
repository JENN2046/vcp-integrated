import AppKit
guard let pid = Int32(CommandLine.arguments[1]), let app = NSRunningApplication(processIdentifier: pid), app.executableURL?.path == CommandLine.arguments[2], app.bundleIdentifier=="com.vcp.chatdesktop" else { exit(2) }
print("macOS normal termination requested",app.terminate())
