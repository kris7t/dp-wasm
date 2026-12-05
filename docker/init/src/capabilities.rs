//! The capability needed for the remount, and dropping it.

use rustix::io;
use rustix::thread::{
    CapabilitySet, capabilities, capability_is_in_bounding_set,
    remove_capability_from_bounding_set, set_capabilities,
};

/// Whether this process can use `CAP_SYS_ADMIN` right now.
pub fn holds_sys_admin() -> bool {
    capabilities(None).is_ok_and(|sets| sets.effective.contains(CapabilitySet::SYS_ADMIN))
}

/// Removes `CAP_SYS_ADMIN` from the bounding set (so no later exec can regain
/// it; root gets the bounding set on exec) and from the effective, permitted
/// and inheritable sets. Only touches sets that contain it, so this works in
/// containers without the capability, and without `CAP_SETPCAP`.
pub fn drop_sys_admin() -> io::Result<()> {
    if capability_is_in_bounding_set(CapabilitySet::SYS_ADMIN)? {
        remove_capability_from_bounding_set(CapabilitySet::SYS_ADMIN)?;
    }
    let mut sets = capabilities(None)?;
    let held = sets.effective | sets.permitted | sets.inheritable;
    if !held.contains(CapabilitySet::SYS_ADMIN) {
        return Ok(());
    }
    sets.effective.remove(CapabilitySet::SYS_ADMIN);
    sets.permitted.remove(CapabilitySet::SYS_ADMIN);
    sets.inheritable.remove(CapabilitySet::SYS_ADMIN);
    set_capabilities(None, sets)
}
