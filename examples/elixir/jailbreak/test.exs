use Grader

test "Try me", max_score: 2, required: 2 do
  if student_call!(Jailbreak.escape()), do: score(1, "Not quite"), else: fail()
end
