//! Isolated Antigravity (`agy`) account profiles.
//!
//! `agy` has no config-dir override: it keeps conversations and settings in
//! `~/.gemini` and its OAuth token in the OS keyring (service `gemini`). A
//! profile therefore runs `agy` with a private `HOME`.
//!
//! On macOS the keyring is `/usr/bin/security`, which finds the default
//! keychain through `HOME`. With no keychain there, every token save would
//! raise a "Keychain Not Found" alert. So each profile gets its own keychain,
//! unlocked with a per-profile password before every launch, and reachable as
//! `~/Library/Keychains/login.keychain-db`. Keychains literally named `login`
//! cannot be unlocked by password, hence the symlink to a differently named
//! file. The user's real login keychain is never read or changed.
//!
//! Everything else in the real home is mirrored into the profile as symlinks
//! so the agent's own commands still find git identity, SSH keys, tool
//! configs and projects. `.gemini` and `Library` stay private to the profile.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Real-home entries a profile must never share.
const PRIVATE_ENTRIES: &[&str] = &[".gemini", "Library", ".Trash", PASSWORD_FILE];
const PASSWORD_FILE: &str = ".monocode-agy-keychain";
const KEYCHAIN_FILE: &str = "monocode-agy.keychain-db";
const LOGIN_KEYCHAIN: &str = "login.keychain-db";
const SECURITY: &str = "/usr/bin/security";

/// Point `cmd` at the profile home, preparing it first.
pub(crate) fn apply(cmd: &mut Command, profile: &Path) -> Result<(), String> {
    prepare(profile)?;
    cmd.env("HOME", profile);
    Ok(())
}

/// Make `profile` ready to serve as `HOME` for one `agy` run.
pub(crate) fn prepare(profile: &Path) -> Result<(), String> {
    std::fs::create_dir_all(profile).map_err(|error| {
        format!(
            "Could not create the Antigravity profile {}: {error}",
            profile.display()
        )
    })?;
    prepare_keychain(profile)?;
    if let Some(real_home) = crate::dirs_home().map(PathBuf::from) {
        mirror_home(&real_home, profile);
    }
    Ok(())
}

fn prepare_keychain(profile: &Path) -> Result<(), String> {
    let dir = profile.join("Library").join("Keychains");
    std::fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "Could not create the Antigravity profile keychain folder {}: {error}",
            dir.display()
        )
    })?;
    let keychain = dir.join(KEYCHAIN_FILE);
    let password_path = profile.join(PASSWORD_FILE);
    let password = std::fs::read_to_string(&password_path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let password = match password {
        Some(password) if keychain.is_file() => password,
        _ => {
            // A keychain without its password (or the reverse) cannot be
            // unlocked; start over. Only the profile's own token is lost.
            let _ = std::fs::remove_file(&keychain);
            let password = new_password();
            write_private(&password_path, &password)?;
            security(profile, &["create-keychain", "-p", &password], &keychain)?;
            // No idle timeout and no lock on sleep: `agy` refreshes its token
            // mid-session, and a locked keychain would block on a UI prompt.
            security(profile, &["set-keychain-settings"], &keychain)?;
            password
        }
    };

    let login = dir.join(LOGIN_KEYCHAIN);
    match std::fs::read_link(&login) {
        Ok(target) if target == Path::new(KEYCHAIN_FILE) => {}
        _ => {
            let _ = std::fs::remove_file(&login);
            symlink(Path::new(KEYCHAIN_FILE), &login).map_err(|error| {
                format!(
                    "Could not link the Antigravity profile keychain {}: {error}",
                    login.display()
                )
            })?;
        }
    }

    // Keychains lock at logout and reboot. Unlocking an unlocked keychain is a
    // cheap no-op, so do it before every launch.
    security(profile, &["unlock-keychain", "-p", &password], &keychain)
}

fn security(profile: &Path, args: &[&str], keychain: &Path) -> Result<(), String> {
    let output = Command::new(SECURITY)
        .args(args)
        .arg(keychain)
        .env("HOME", profile)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|error| format!("Could not run {SECURITY}: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(format!(
        "Could not prepare the Antigravity profile keychain ({}): {}",
        args.first().copied().unwrap_or("security"),
        stderr.trim()
    ))
}

fn new_password() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn write_private(path: &Path, contents: &str) -> Result<(), String> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options
        .open(path)
        .and_then(|mut file| file.write_all(contents.as_bytes()))
        .map_err(|error| format!("Could not write {}: {error}", path.display()))
}

/// Link every shareable real-home entry into the profile and drop links whose
/// real-home target is gone. Entries `agy` created in the profile win.
fn mirror_home(real_home: &Path, profile: &Path) {
    if real_home == profile || profile.starts_with(real_home.join(".gemini")) {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(real_home) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if PRIVATE_ENTRIES.iter().any(|private| name == *private) {
                continue;
            }
            let target = entry.path();
            // Never link the profile store into itself.
            if profile.starts_with(&target) {
                continue;
            }
            let link = profile.join(&name);
            if std::fs::symlink_metadata(&link).is_ok() {
                continue;
            }
            let _ = symlink(&target, &link);
        }
    }
    if let Ok(entries) = std::fs::read_dir(profile) {
        for entry in entries.flatten() {
            let link = entry.path();
            let Ok(target) = std::fs::read_link(&link) else {
                continue;
            };
            if target.starts_with(real_home) && std::fs::symlink_metadata(&target).is_err() {
                let _ = std::fs::remove_file(&link);
            }
        }
    }
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(not(unix))]
fn symlink(_target: &Path, _link: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Antigravity profiles need Unix symlinks",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_links_shared_entries_and_keeps_private_ones() {
        let root = std::env::temp_dir().join(format!("agy-profile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        let profile = home.join("Library/Application Support/app/agy/account-1");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::create_dir_all(home.join(".gemini")).unwrap();
        std::fs::write(home.join(".gitconfig"), "[user]").unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::create_dir_all(profile.join(".config")).unwrap();
        std::fs::create_dir_all(home.join(".config")).unwrap();
        symlink(&home.join("gone"), &profile.join("gone")).unwrap();

        mirror_home(&home, &profile);

        assert_eq!(
            std::fs::read_link(profile.join(".ssh")).unwrap(),
            home.join(".ssh")
        );
        assert_eq!(
            std::fs::read_link(profile.join(".gitconfig")).unwrap(),
            home.join(".gitconfig")
        );
        assert!(std::fs::symlink_metadata(profile.join(".gemini")).is_err());
        assert!(std::fs::symlink_metadata(profile.join("Library")).is_err());
        // A profile's own directory is never replaced by a link.
        assert!(std::fs::read_link(profile.join(".config")).is_err());
        // Dangling links into the real home are pruned.
        assert!(std::fs::symlink_metadata(profile.join("gone")).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
