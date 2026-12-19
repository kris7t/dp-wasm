# Scheduling with CLP(FD)

Implement `schedule(First, Second)` as a CLP(FD) relation. Both tasks start
in slots 1 through 4, and the second task starts exactly one slot after
the first. The predicate leaves labeling to the caller.

The grader keeps both constrained variables as handles, labels them in
the student VM, and collects the schedules. Another test refines a
detached copy and checks that the original domain is preserved.

```sh
npm run build:swipl
npm run grade -- examples/prolog/schedule examples/prolog/schedule/submissions
```
