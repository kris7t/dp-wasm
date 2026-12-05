//! `dp-wasm-init`: entrypoint of the dp-wasm container image.
//!
//! Docker mounts a container's (private) cgroup namespace read-only. With
//! `CAP_SYS_ADMIN`, this remounts it read-write so that the grader can confine
//! its sandbox processes in child cgroups. It then drops `CAP_SYS_ADMIN` from
//! all capability sets before executing the program, so nothing that handles
//! assignments or submissions ever holds it.
//!
//! The default AppArmor profiles of container runtimes deny mounts, so the
//! container has to start unconfined (`--security-opt apparmor=unconfined`)
//! for the remount. The runtime's default profile is then put back for the
//! program (see [`apparmor::restore_default_profile`]); if that isn't
//! possible, this refuses to run rather than leave the container unconfined.
//!
//! If the runtime already mounted the cgroup namespace read-write (e.g. a
//! Kubernetes pod configured for it), none of this is needed, the runtime's
//! AppArmor setting is left alone, and only the capability is dropped.

mod apparmor;
mod capabilities;
mod cgroup;

use std::env;
use std::os::unix::process::CommandExt as _;
use std::process::{Command, ExitCode};

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let Some(program) = args.next() else {
        eprintln!("usage: dp-wasm-init program [arguments...]");
        return ExitCode::from(2);
    };

    if !cgroup::writable() {
        if let Err(error) = cgroup::remount_writable() {
            eprintln!(
                "dp-wasm-init: {} stays read-only ({error}); cgroup confinement needs \
                 --cap-add SYS_ADMIN, and --security-opt apparmor=unconfined where AppArmor \
                 is enabled",
                cgroup::MOUNT_POINT
            );
        }
        // The container was presumably started unconfined only for the remount.
        if apparmor::unconfined()
            && let Err(message) = apparmor::restore_default_profile()
        {
            eprintln!("dp-wasm-init: refusing to run unconfined: {message}");
            return ExitCode::FAILURE;
        }
    }

    if let Err(error) = capabilities::drop_sys_admin() {
        eprintln!("dp-wasm-init: dropping CAP_SYS_ADMIN: {error}");
        return ExitCode::FAILURE;
    }
    let error = Command::new(&program).args(args).exec();
    eprintln!(
        "dp-wasm-init: executing {}: {error}",
        program.to_string_lossy()
    );
    ExitCode::from(127)
}
