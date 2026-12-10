/**
 * A check of the method (see "Verifying the system by parts" in
 * docs/formal-verification.md): two contracts, each of which sends once it
 * has received from the other. Each one's progress is conditional, weak
 * fairness of a step its input enables, so each holds on its own; composed,
 * nothing makes either send. Its progress and dead-end checks must fail:
 * circular reliance on progress is never taken for progress.
 */
module circular {
  var gotX: bool
  var gotY: bool
  var sentX: bool
  var sentY: bool
  val vars = (gotX, gotY, sentX, sentY)
  action init = all { gotX' = false, gotY' = false, sentX' = false, sentY' = false }
  action sendX = all { gotY, not(sentX), sentX' = true, gotX' = true, gotY' = gotY, sentY' = sentY }
  action sendY = all { gotX, not(sentY), sentY' = true, gotY' = true, gotX' = gotX, sentX' = sentX }
  action step = any { sendX, sendY }
  temporal fair = weakFair(sendX, vars) and weakFair(sendY, vars)
  temporal bothSend = fair implies eventually(sentX and sentY)
  temporal noDeadEnd = always(enabled(step))
}
