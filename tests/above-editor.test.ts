import assert from "node:assert/strict";
import { layout, setSection } from "../extensions/shared/above-editor.ts";

const plan = { label: "Plan · 1 of 3", lines: ["✓ Add the file", "▸ Update the installer", "  Test it"] };
const helpers = { label: "Helpers · 1 running", lines: ["⠋ Check readme 12s"] };

// wide: side by side, the helpers start 4 spaces after the longest plan line
assert.deepEqual(layout(plan, helpers, 100), [
	" Plan · 1 of 3             Helpers · 1 running",
	" ✓ Add the file            ⠋ Check readme 12s",
	" ▸ Update the installer",
	"   Test it",
]);

// more helpers than plan lines: the plan column is padded
assert.deepEqual(layout({ label: "Plan · 0 of 1", lines: ["▸ One"] }, { label: "Helpers · 2 running", lines: ["⠋ A 1s", "⠋ B 2s"] }, 100), [
	" Plan · 0 of 1    Helpers · 2 running",
	" ▸ One            ⠋ A 1s",
	"                  ⠋ B 2s",
]);

// a long step is cut so the helpers still fit
const long = { label: "Plan · 0 of 1", lines: [`▸ ${"x".repeat(80)}`] };
const plain = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");
const cut = layout(long, helpers, 80).map(plain);
assert.ok(cut.every((l) => l.length <= 80));
assert.match(cut[1], /x… {4}⠋ Check readme 12s$/);

// narrow: stacked, with a blank line between
assert.deepEqual(layout(plan, helpers, 40), [
	" Plan · 1 of 3",
	" ✓ Add the file",
	" ▸ Update the installer",
	"   Test it",
	"",
	" Helpers · 1 running",
	" ⠋ Check readme 12s",
]);

// only one section
assert.deepEqual(layout(undefined, helpers, 100), [" Helpers · 1 running", " ⠋ Check readme 12s"]);
assert.deepEqual(layout(plan, undefined, 100)[0], " Plan · 1 of 3");
assert.deepEqual(layout(undefined, undefined, 100), []);

// setSection keeps both sections in one widget and clears it when both are gone
let content: any = "unset";
const ui = { setWidget: (key: string, c: any) => (assert.equal(key, "plan-and-helpers"), (content = c)) };
setSection(ui, "plan", plan);
setSection(ui, "helpers", helpers);
assert.equal(content().render(100)[0], " Plan · 1 of 3             Helpers · 1 running");
setSection(ui, "plan", undefined);
assert.deepEqual(content().render(100), [" Helpers · 1 running", " ⠋ Check readme 12s"]);
setSection(ui, "helpers", undefined);
assert.equal(content, undefined);
