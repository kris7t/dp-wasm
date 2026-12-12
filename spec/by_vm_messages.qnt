/**
 * The messages of the `by_vm` abstraction (see "Concrete and abstract" in
 * docs/formal-verification.md) that differ from the concrete ones: what a
 * request to a host is to lease `v`.
 */
module by_vm_messages {
  /** A request about `v`'s VM, the end of the stream, or one about no VM there could be (a negative id), which every VM sees. */
  type LeaseRequest = ALease | ADispose | AEnd | AInvalid
}
