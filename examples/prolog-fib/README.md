# Fibonacci in Prolog

Implement `fib(N, F)`. For each nonnegative integer `N`, return exactly
one Fibonacci number `F`. For negative integers the predicate should fail.

The grader generates cases with `forall/1` and computes expected answers
from `reference.pl` during compilation. It imports the runtime comparison
from `checks.pl`. The two submissions illustrate a correct implementation
and one that gives an extra answer.

```sh
npm run build:swipl
npm run grade -- examples/prolog-fib examples/prolog-fib/submissions
```
