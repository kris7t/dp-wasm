/**
 * A check of the method (see "Verifying the system by parts" in
 * docs/formal-verification.md), wired in spec/circular.json: two contracts,
 * each of which sends once it has received from the other. Each one's
 * progress is conditional, a fair step that its input enables, so each
 * holds on its own; composed, nothing makes either send. The system's
 * progress and dead-end checks must fail: circular reliance on progress is
 * never taken for progress.
 */
module circular {
  /** A signal carries nothing. */
  type Signal = bool

  type Side = { got: bool, sent: bool }

  pure val sideInit: Side = { got: false, sent: false }

  pure def received(s: Side): Side = { ...s, got: true }
  pure def maySignal(s: Side): bool = s.got and not(s.sent)
  pure def signalled(s: Side): Side = { ...s, sent: true }
  pure def waiting(s: Side): bool = maySignal(s)
  pure def signals(s: Side): Set[Signal] = if (maySignal(s)) Set(true) else Set()

  /** Observer: which sides sent. */
  type Both = { x: bool, y: bool }

  pure val bothInit: Both = { x: false, y: false }
  pure def notBoth(o: Both): bool = not(o.x and o.y)
}
