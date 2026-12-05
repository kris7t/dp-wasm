//! The container's cgroup v2 mount.

use rustix::fs::{StatVfsMountFlags, statvfs};
use rustix::io;
use rustix::mount::{MountFlags, mount_remount};

pub const MOUNT_POINT: &str = "/sys/fs/cgroup";

/// Whether the cgroup filesystem is mounted read-write.
pub fn writable() -> bool {
    statvfs(MOUNT_POINT).is_ok_and(|fs| !fs.f_flag.contains(StatVfsMountFlags::RDONLY))
}

/// Remounts the cgroup filesystem read-write, keeping the usual flags.
/// Needs `CAP_SYS_ADMIN`, and an AppArmor confinement that allows mounts.
pub fn remount_writable() -> io::Result<()> {
    let flags = MountFlags::NOSUID | MountFlags::NODEV | MountFlags::NOEXEC | MountFlags::RELATIME;
    mount_remount(MOUNT_POINT, flags, "")
}
