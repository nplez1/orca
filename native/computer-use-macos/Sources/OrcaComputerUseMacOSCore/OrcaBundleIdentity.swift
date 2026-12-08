import Foundation

/// The identity this fork ships under, in one place.
///
/// Every value here has a twin outside Swift: `ORCA_APP_ID` in
/// `src/shared/local-build-compatibility.ts` and `COMPUTER_USE_BUNDLE_ID` in
/// `config/scripts/computer-use-bundle-identity.mjs`, both pinned by
/// `config/scripts/computer-use-bundle-identity.test.mjs`.
public enum OrcaBundleIdentity {
    public static let appId = "com.nplez1.orca"
    public static let devBundleId = "\(appId).dev"
    public static let computerUseBundleId = "\(appId).computer-use"

    /// Why: an unpackaged run is `com.github.Electron` — Playwright launches the stock Electron
    /// binary, so the dev harness peer is not Orca-named. Same caveat as
    /// `isOrcaPreferencesDomain` in src/main/macos-press-and-hold-default.ts.
    private static let unpackagedHarnessBundleId = "com.github.Electron"

    /// Whether an Orca-owned process may drive this helper over its socket.
    public static func isTrustedPeer(bundleId: String?) -> Bool {
        guard let bundleId else {
            return false
        }
        // `devBundleId` is a per-worktree app; `.dev.` covers its helper and wrapper bundles.
        return bundleId == appId
            || bundleId == devBundleId
            || bundleId.hasPrefix("\(devBundleId).")
            || bundleId == unpackagedHarnessBundleId
    }
}

/// Decides when the helper demands that its socket peer is signed by the helper's own team.
/// Why here: upstream keeps this beside its `TrustedOrcaApplication`, which this fork deletes for
/// its upstream bundle-id literals; the signing rule is identity-free, so it is ported instead.
public enum AgentPeerSigningPolicy {
    /// The Team ID a peer must carry, or nil when the helper falls back to bundle-id matching.
    public static func requiredPeerTeamIdentifier(
        helperTeamIdentifier: String?,
        helperHasHardenedRuntime: Bool
    ) -> String? {
        // Why hardened runtime and not the Team ID alone: `pnpm dev` signs the helper with any
        // local Apple Development or Developer ID identity while its Electron peer stays ad-hoc,
        // so a Team ID alone would lock every dev build out. Only release signing adds the runtime.
        guard helperHasHardenedRuntime,
              let helperTeamIdentifier,
              !helperTeamIdentifier.isEmpty
        else {
            return nil
        }
        return helperTeamIdentifier
    }
}
