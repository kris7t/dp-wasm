/** The instances of `leases` that `npm run check:spec` and the model checkers check. */

/** Simulated: three VMs, either host. */
module leases_sim {
  import leases_props(N = 3, MAX_FORGED = 2, HOSTS = Set(true, false)).* from "./leases_props"
}

/** Small enough to check exhaustively: two VMs, an honest host. */
module leases_honest {
  import leases_props(N = 2, MAX_FORGED = 1, HOSTS = Set(true)).* from "./leases_props"
}

/** Small enough to check exhaustively: two VMs, a compromised host. */
module leases_compromised {
  import leases_props(N = 2, MAX_FORGED = 1, HOSTS = Set(false)).* from "./leases_props"
}
