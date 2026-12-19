//! Restoring the container runtime's default AppArmor profile.

use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write as _};

use rustix::mount::{MountFlags, UnmountFlags, mount, unmount};

const DOCKER_PROFILE: &str = "docker-default";
const PODMAN_PROFILE_PREFIX: &str = "containers-default-";
/// Names the profile to restore, for runtimes with other defaults.
const PROFILE_VARIABLE: &str = "DP_WASM_APPARMOR_PROFILE";
const SECURITYFS: &str = "/sys/kernel/security";
const PROFILES: &str = "/sys/kernel/security/apparmor/profiles";

/// Whether AppArmor is enabled and confines this process with no profile.
/// The legacy path may hold an SELinux context instead (e.g.
/// `unconfined_u:…`), hence the exact comparison.
pub fn unconfined() -> bool {
    [
        "/proc/self/attr/apparmor/current",
        "/proc/self/attr/current",
    ]
    .iter()
    .find_map(|path| fs::read_to_string(path).ok())
    .is_some_and(|label| label.trim_end() == "unconfined")
}

/// Has AppArmor confine the next exec with the container runtime's default
/// profile: the one named by `DP_WASM_APPARMOR_PROFILE`, if set; else
/// `docker-default`, which can be tried by name; else the newest loaded
/// `containers-default-*`, whose name carries the version of Podman's
/// containers/common library and has to be looked up in the profile list.
pub fn restore_default_profile() -> Result<(), String> {
    let switch = |profile: &str| {
        on_exec(profile)
            .map_err(|error| format!("cannot switch to the {profile} AppArmor profile: {error}"))
    };
    if let Some(profile) = env::var_os(PROFILE_VARIABLE).filter(|profile| !profile.is_empty()) {
        return switch(&profile.to_string_lossy());
    }
    if on_exec(DOCKER_PROFILE).is_ok() {
        return Ok(());
    }
    let list = loaded_profiles().map_err(|error| {
        format!(
            "{DOCKER_PROFILE} is not loaded, and the loaded AppArmor profiles can't be listed: \
             {error}"
        )
    })?;
    let profile = newest_podman_profile(profile_names(&list)).ok_or_else(|| {
        format!(
            "neither {DOCKER_PROFILE} nor a {PODMAN_PROFILE_PREFIX}* AppArmor profile is loaded"
        )
    })?;
    switch(profile)
}

/// Asks AppArmor to confine the next exec with `profile`. Fails if the
/// profile isn't loaded; the request must be a single write.
fn on_exec(profile: &str) -> io::Result<()> {
    let request = format!("exec {profile}");
    let mut last_error = io::Error::from(io::ErrorKind::NotFound);
    for path in ["/proc/self/attr/apparmor/exec", "/proc/self/attr/exec"] {
        match OpenOptions::new().write(true).open(path) {
            Ok(mut file) => match file.write(request.as_bytes()) {
                Ok(written) if written == request.len() => return Ok(()),
                Ok(_) => last_error = io::Error::from(io::ErrorKind::WriteZero),
                Err(error) => last_error = error,
            },
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

/// Reads the list of loaded profiles, mounting securityfs briefly if the
/// container doesn't have it.
fn loaded_profiles() -> io::Result<String> {
    if let Ok(list) = fs::read_to_string(PROFILES) {
        return Ok(list);
    }
    let flags = MountFlags::NOSUID | MountFlags::NODEV | MountFlags::NOEXEC;
    mount("securityfs", SECURITYFS, "securityfs", flags, None)?;
    let list = fs::read_to_string(PROFILES);
    let _ = unmount(SECURITYFS, UnmountFlags::empty());
    list
}

/// Profile names from the `profiles` file: one `name (mode)` per line.
fn profile_names(list: &str) -> impl Iterator<Item = &str> {
    list.lines()
        .filter_map(|line| line.rsplit_once(" (").map(|(name, _mode)| name))
}

/// The newest `containers-default-*` profile.
fn newest_podman_profile<'a>(names: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    names
        .into_iter()
        .filter_map(|name| Some((name, version_key(name.strip_prefix(PODMAN_PROFILE_PREFIX)?))))
        .max_by(|(_, a), (_, b)| a.cmp(b))
        .map(|(name, _)| name)
}

/// `"0.57.10"` → `[0, 57, 10]`, so that versions compare numerically.
fn version_key(version: &str) -> Vec<u64> {
    version
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().unwrap_or(u64::MAX))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_profile_names() {
        let list =
            "docker-default (enforce)\n/usr/bin/man (enforce)\nlsb (with spaces) (complain)\n";
        assert_eq!(
            profile_names(list).collect::<Vec<_>>(),
            ["docker-default", "/usr/bin/man", "lsb (with spaces)"]
        );
    }

    #[test]
    fn picks_the_newest_podman_profile_numerically() {
        let names = [
            "containers-default-0.57.10",
            "containers-default-0.57.9",
            "other",
        ];
        assert_eq!(
            newest_podman_profile(names),
            Some("containers-default-0.57.10")
        );
    }

    #[test]
    fn finds_nothing_without_a_podman_profile() {
        assert_eq!(
            newest_podman_profile(["docker-default", "/usr/bin/man"]),
            None
        );
    }
}
