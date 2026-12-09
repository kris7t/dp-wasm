/**
 * The instances of `leases` that the model checkers check exhaustively. The
 * simulated instance is described in leases_sim.json (see mbt.mjs).
 */

/** Small enough to check exhaustively: two VMs, an honest host. */
module leases_honest {
  import leases_props(N = 2, MAX_FORGED = 1, HOSTS = Set(true)).* from "./leases_props"
}

/** Small enough to check exhaustively: two VMs, a compromised host. */
module leases_compromised {
  import leases_props(N = 2, MAX_FORGED = 1, HOSTS = Set(false)).* from "./leases_props"
}
