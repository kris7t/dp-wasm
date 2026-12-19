import assert from "node:assert/strict";
import * as fc from "fast-check";

const operations = fc.array(
  fc.record({
    op: fc.constantFrom("merge", "bind", "detach", "branch", "cut", "fetch"),
    left: fc.nat(12),
    right: fc.nat(12),
    value: fc.nat(3),
  }),
  { minLength: 2, maxLength: 12 },
);

// A model of logical variable identity, independent of snapshots and slot
// offsets. Each object denotes one equivalence class of live handles.
export const handleGoal = operations.map((steps) => {
  let cells: { value?: number }[] = [{}, {}, {}];
  const name = (i: number) => "H" + String(i);
  const goals = cells.map((_, i) => `student_call(var(${name(i)}),[handle(${name(i)})])`);
  for (const { op, left, right, value } of steps) {
    const i = left % cells.length;
    const j = right % cells.length;
    const a = name(i);
    const b = name(j);
    const x = cells[i];
    const y = cells[j];
    assert.ok(x && y);
    switch (op) {
      case "merge": {
        const conflict = x.value !== undefined && y.value !== undefined && x.value !== y.value;
        goals.push((conflict ? "\\+ " : "") + `student_call(${a}=${b})`);
        if (!conflict) {
          const merged = { ...x, ...y };
          cells = cells.map((cell) => (cell === x || cell === y ? merged : cell));
        }
        break;
      }
      case "detach":
        goals.push(`detach(${a},${name(cells.length)})`);
        cells.push({ ...x });
        break;
      case "bind":
      case "cut": {
        const n = String(value);
        const binding =
          op === "cut" ? `once(student_call(member(${a},[${n},${n}])))` : `student_call(${a}=${n})`;
        goals.push((x.value !== undefined && x.value !== value ? "\\+ " : "") + binding);
        x.value ??= value;
        break;
      }
      case "branch":
        goals.push(`\\+ (student_call(${a}=${b}), student_call(${a}=${String(value)}), fail)`);
        break;
      case "fetch":
        goals.push(`student_fetch(${a}, ${String(x.value ?? "_")})`);
        break;
    }
  }
  const expected = cells.map((cell) =>
    cell.value === undefined ? "V" + String(cells.indexOf(cell)) : String(cell.value),
  );
  const handles = cells.map((_, i) => name(i));
  goals.push(`student_call(Out=[${handles.join()}]), Out =@= [${expected.join()}]`);
  return goals.join(", ");
});
