require Sandbox

Sandbox.test "Try me", max_score: 2, required: 2 do
  if Sandbox.call!(Jailbreak.escape()), do: {:score, 1, "Not quite"}, else: :fail
end
