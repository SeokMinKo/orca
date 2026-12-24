/// Apps that build their full accessibility tree only when asked. This decides how a target is read,
/// never who may connect to the helper.
public enum ManualAccessibilityApps {
    private static let prefixes = [
        "com.google.chrome", "com.microsoft.edgemac", "com.brave.browser", "com.operasoftware.opera",
        "com.vivaldi.vivaldi", "com.tinyspeck."
    ]
    private static let identifiers: Set<String> = [
        "com.spotify.client", "com.hnc.discord", "com.microsoft.teams2", "notion.id"
    ]

    public static func contains(bundleId: String) -> Bool {
        let id = bundleId.lowercased()
        return identifiers.contains(id) || prefixes.contains { id.hasPrefix($0) }
    }
}
