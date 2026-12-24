# Code Signing Policy

> Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Status and Scope

- **Current status:** Onboarding to SignPath Foundation. Test signing runs only in the manual non-release workflow [`.github/workflows/signpath-test.yml`](.github/workflows/signpath-test.yml) using a self-signed test certificate. Public GitHub Releases will be signed only after SignPath Foundation reviews the setup, imports the production certificate, and `SIGNPATH_RELEASE_SIGNING_ENABLED` is enabled. Self-signed test certificates are never used for public releases.
- **Covered Windows binaries (built directly from this repository's source code):**
  - `UltimaVLESS-Setup-<version>.exe` (Windows NSIS installer);
  - `UltimaVLESS-Portable-<version>.exe` (Windows portable package);
  - `UltimaVLESS.exe` (Electron desktop application executable);
  - `resources/bin/ultima-wfp.exe` (Windows Kill Switch WFP helper compiled from `native/windows/kill-switch.cpp`).
- **Excluded artifacts (not signed with the SignPath Foundation certificate):**
  - Third-party upstream binaries bundled unmodified, including `resources/bin/xray.exe` (XTLS/Xray-core), `resources/bin/wintun.dll` (WireGuard), and upstream Electron/Chromium runtime DLLs;
  - The dynamically generated NSIS uninstaller stub compiled inside `makensis`;
  - Non-Windows packages (macOS, Linux, Android), local developer builds, and pull-request builds.

## Build and Release Provenance

- Official Windows release binaries are built exclusively on GitHub-hosted `windows-latest` runners via [`.github/workflows/release.yml`](.github/workflows/release.yml) from tagged release commits in `sliva-name/ultimaVLESS`.
- No official release artifact is built or signed on a developer workstation.
- SignPath verifies build origin via the GitHub Trusted Build System and the SignPath GitHub App before applying Authenticode signatures inside SignPath's HSM. Private signing keys are never exported to GitHub Actions runners or maintainer machines.
- Artifact configurations are version-controlled in [`signpath/windows-app-artifact-configuration.xml`](signpath/windows-app-artifact-configuration.xml) and [`signpath/windows-artifact-configuration.xml`](signpath/windows-artifact-configuration.xml).
- Release builds enforce `Get-AuthenticodeSignature` status `Valid` on all four signed Windows executables before uploading to GitHub Releases and regenerate `.blockmap` and `latest.yml` (`sha512`, `size`) after signing.

## Team Roles and Responsibilities

All maintainers with repository or SignPath access enforce multi-factor authentication (2FA) on both GitHub and SignPath:

- **Committers and Reviewers:** `@sliva-name` (project maintainer).
- **SignPath Approvers:** `@sliva-name` (reviews and approves production signing requests in SignPath).

## Privacy Policy

Ultima VLESS Client is free, open-source software (MIT license) with no accounts, no ads, and no telemetry enabled by default:

- **Telemetry and crash reporting:** Official releases do not enable telemetry or crash reporting (`SENTRY_DSN` / `VITE_SENTRY_DSN` is not configured in CI release builds, so the optional Sentry integration stays disabled). Even if explicitly configured in a custom build, IP addresses, cookies, and HTTP bodies are stripped before sending.
- **Local data:** Server links, subscriptions, routing rules, settings, and diagnostic logs are stored locally on the user's device.
- **Network connections:**
  - Proxy and VPN tunnel traffic is sent only to servers explicitly added or imported by the user;
  - Subscription refreshes contact only the URLs added by the user (optional Yandex Translate proxy fetching and per-subscription HWID headers are disabled by default and opt-in per subscription);
  - Automatic update checks query GitHub Releases (`github.com/sliva-name/ultimaVLESS`) for release metadata (`latest.yml`) and installers;
  - Server latency checks run only when initiated by the user against configured servers.
- **Malware and unwanted software:** The project contains no malware, adware, or bundled third-party offers.

## Key Protection and Incident Response

- Private signing keys remain inside SignPath Foundation's HSM; no `.pfx` or key material is stored in GitHub or on maintainer devices.
- If compromise of a maintainer account, workflow, or API token is suspected:
  1. Set `SIGNPATH_RELEASE_SIGNING_ENABLED` to `false` (or remove it) in repository variables.
  2. Revoke and rotate `SIGNPATH_API_TOKEN` in SignPath and GitHub Secrets.
  3. Notify SignPath Foundation immediately for review and potential certificate revocation.
