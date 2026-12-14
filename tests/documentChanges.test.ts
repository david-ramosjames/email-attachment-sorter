import { test } from "node:test";
import { strict as assert } from "node:assert";
import { changedCases } from "../src/services/documentChangeQueue.js";

test("Only direct case roots trigger hints, including deletes, with no duplicate case work", () => {
  const cases = changedCases("/Team/Cases/", [
    { path: "/team/cases/123. Client/docs/456. Other/letter.pdf" },
    { path: "/TEAM/CASES/123. Client/upload.jpg" },
    { path: "/team/cases/777. Removed" },
    { path: "/team/cases-other/888. Outside/root" },
    { path: "/team/cases/Unassigned/333. Not a root/file" },
  ]);
  assert.deepEqual(cases, ["123", "777"]);
});
