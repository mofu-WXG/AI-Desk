import AppKit

do {
    let configuration = try ShellConfiguration(
        arguments: Array(CommandLine.arguments.dropFirst()),
        environment: ProcessInfo.processInfo.environment
    )
    if configuration.checkOnly {
        print("AI Desk 配置校验通过")
    } else {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = AppDelegate(configuration: configuration)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
} catch {
    FileHandle.standardError.write(Data("AI Desk：\(error)\n".utf8))
    exit(2)
}
