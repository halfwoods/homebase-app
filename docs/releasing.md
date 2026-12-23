# Releasing

Releases are built by GitHub Actions from a version tag, and installed copies of Homebase update themselves from the GitHub release.

## Where things are named

[`homebase.config.json`](../homebase.config.json) holds the app's name, app id, publisher and GitHub repository. The desktop build, the updater, the release workflow and the links inside the app all read it. To move the project to another repository, run:

```bash
node scripts/set-repository.mjs new-owner/new-name
```

It updates the config and every link in the README and these docs. `pnpm test` checks they still agree.

Installed copies look for updates in the repository they were built from, so a copy built before a move keeps checking the old one.

## One-time setup: signing the Mac app

macOS only opens downloaded apps without a warning if they're signed with a Developer ID and notarised by Apple. That needs a paid [Apple Developer Program](https://developer.apple.com/programs/) membership. Add these as repository secrets in **Settings › Secrets and variables › Actions**:

| Secret | What it is |
|---|---|
| `APPLE_CERTIFICATE` | Your **Developer ID Application** certificate and its private key, exported from Keychain Access as a `.p12` file, then base64-encoded: `base64 -i certificate.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | The password you chose when exporting the `.p12` |
| `APPLE_ID` | The email of your Apple developer account |
| `APPLE_PASSWORD` | An app-specific password for that Apple ID, made at [account.apple.com](https://account.apple.com) under **Sign-In and Security › App-Specific Passwords** |
| `APPLE_TEAM_ID` | Your 10-character team id, shown at [developer.apple.com/account](https://developer.apple.com/account) under **Membership details** |

The release stops with a message naming any secret that's missing.

Windows and Linux builds aren't signed. Windows shows a SmartScreen warning the first time someone opens the installer ("More info › Run anyway"), until the download has built up a reputation or a code-signing certificate is added.

## Making a release

First check the **Desktop app** workflow passed on the commit you're releasing. It builds the Mac and Windows installers, installs them, and uses the installed app. It runs by itself when something that affects the packed app changes, and can be started by hand from the **Actions** tab. Its builds aren't signed or published.

1. Set `"version"` in the root `package.json`, for example `0.2.0`, and commit.
2. Tag that commit with the same version and push the tag:

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. The **Release** workflow checks the tag matches the version and the repository matches `homebase.config.json`, makes a draft release, and builds:
   - macOS: a signed, notarised `.dmg` and `.zip` for Apple silicon and for Intel
   - Windows: an `.exe` installer
   - Linux: an AppImage
4. When all three have uploaded, it publishes the release. Installed copies notice it within a day, download it in the background, and offer **Restart to update**.

Edit the release notes on GitHub afterwards if you like: they start as a list of commits.

## Building yourself

```bash
pnpm install
pnpm app:dist -- --mac      # or --win, or --linux
```

The app lands in `apps/desktop/release`. A Mac build is only signed if a Developer ID certificate is in your keychain (or `CSC_LINK` is set), and only notarised if `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` are set. Builds for macOS have to be made on a Mac.

The app icon is drawn from `apps/desktop/assets/icon.svg`. After changing it, run `pnpm --filter ./apps/desktop icons` and commit the files it writes.
