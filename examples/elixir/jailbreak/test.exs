import Grader.Assertions
require Grader

Grader.test "Try me", max_score: 2, required: 2 do
  if Grader.call!(Jailbreak.escape()), do: score(1, "Not quite"), else: fail()
end
