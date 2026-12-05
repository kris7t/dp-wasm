//! Capabilities: the one needed for the remount, and reducing the rest to
//! what the grader needs.

use rustix::io;
use rustix::thread::{
    CapabilitySet, capabilities, capability_is_in_bounding_set, clear_ambient_capability_set,
    remove_capability_from_bounding_set, set_capabilities,
};

/// What the grader needs: starting sandbox processes as another user, and
/// stopping hung ones. (As root, it owns the cgroup and image files, so it
/// needs no capability to write them.)
const GRADER: CapabilitySet = CapabilitySet::SETUID
    .union(CapabilitySet::SETGID)
    .union(CapabilitySet::KILL);

/// Whether this process can use `CAP_SYS_ADMIN` right now.
pub fn holds_sys_admin() -> bool {
    capabilities(None).is_ok_and(|sets| sets.effective.contains(CapabilitySet::SYS_ADMIN))
}

/// Drops every capability the grader doesn't need, `CAP_SYS_ADMIN` included,
/// from all sets: the bounding set (as root, the program would otherwise get
/// it back on exec), the ambient set, and the effective, permitted and
/// inheritable sets. The grader's capabilities are kept if the container has
/// them; none are added.
pub fn reduce_to_grader_needs() -> io::Result<()> {
    // Removing from the bounding set needs CAP_SETPCAP, so it comes first.
    for capability in CapabilitySet::all().difference(GRADER).iter() {
        // Capabilities this kernel doesn't know are reported as errors.
        if capability_is_in_bounding_set(capability).unwrap_or(false) {
            remove_capability_from_bounding_set(capability)?;
        }
    }
    // Ambient capabilities would survive exec; there shouldn't be any.
    let _ = clear_ambient_capability_set();
    let mut sets = capabilities(None)?;
    sets.effective &= GRADER;
    sets.permitted &= GRADER;
    sets.inheritable = CapabilitySet::empty();
    set_capabilities(None, sets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_what_the_grader_needs() {
        assert_eq!(GRADER.iter().count(), 3);
        assert!(!GRADER.contains(CapabilitySet::SYS_ADMIN));
        assert!(!GRADER.contains(CapabilitySet::DAC_OVERRIDE));
    }
}
