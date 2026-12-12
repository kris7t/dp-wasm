/**
 * The messages of the `by_vm` abstraction (see "Concrete and abstract" in
 * docs/formal-verification.md) that differ from the concrete ones: what a
 * request to a host is to lease `v`.
 */
module by_vm_messages {
  /**
   * A request about `v`'s VM, the end of the stream, a lease of a VM
   * numbered above `v`'s, or one about no VM a lease could have (a negative
   * id), which every lease sees.
   */
  type LeaseRequest = ALease | ADispose | AEnd | ALeaseAbove | AInvalid
}
