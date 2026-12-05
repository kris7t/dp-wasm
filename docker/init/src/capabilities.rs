//! Dropping the capability that was only needed for the remount.

use rustix::io;
use rustix::thread::{
    CapabilitySet, capabilities, remove_capability_from_bounding_set, set_capabilities,
};

/// Removes `CAP_SYS_ADMIN` from the bounding set (so no later exec can regain
/// it) and from the effective, permitted and inheritable sets.
pub fn drop_sys_admin() -> io::Result<()> {
    remove_capability_from_bounding_set(CapabilitySet::SYS_ADMIN)?;
    let mut sets = capabilities(None)?;
    sets.effective.remove(CapabilitySet::SYS_ADMIN);
    sets.permitted.remove(CapabilitySet::SYS_ADMIN);
    sets.inheritable.remove(CapabilitySet::SYS_ADMIN);
    set_capabilities(None, sets)
}
