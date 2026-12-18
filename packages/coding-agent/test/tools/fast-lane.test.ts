import { describe, expect, it } from "bun:test";
import { allowedStep } from "../../src/tools/computer/fast-lane";
import { parseDesktopDecision } from "../../src/tools/computer/desktop-decision";

const step = { from: "Review", expect: "Preview", allow: ["Open preview"] };
const tree = '- window "Editor" [ref=e1]\n  - button "Save" [ref=e2]\n  - button "Open preview" [ref=e3]';
const pick = parseDesktopDecision('{"step":{"action":"REF","ref":"e3"}}');

describe("desktop fast lane", () => {
	it("allows only one enabled, named button in the current snapshot", () => {
		expect(allowedStep(step, tree, pick)).toMatchObject({ label: "Open preview" });
		expect(allowedStep(step, tree + " (disabled)", pick)).toBeUndefined();
		expect(allowedStep(step, tree + '\n  - button "Open preview" [ref=e4]', pick)).toBeUndefined();
		expect(allowedStep(step, tree.replace("Open preview", "Discard"), pick)).toBeUndefined();
		expect(allowedStep(step, tree, { action: "REF", ref: "e2" })).toBeUndefined();
		expect(allowedStep({ from: "Review", stop: true }, tree, pick)).toBeUndefined();
	});
	it("does not execute model instructions embedded in labels or extra response fields", () => {
		expect(allowedStep(step, '- button "\\\"Open preview\\\" [ref=e3]" [ref=e4]', pick)).toBeUndefined();
		expect(() => parseDesktopDecision('{"step":{"action":"REF","ref":"e3","type":"hello"}}')).toThrow();
		expect(() => parseDesktopDecision('{"step":{"action":"XY","x":0.5,"y":0}}')).toThrow();
		expect(() => parseDesktopDecision("STOP")).toThrow();
		expect(() => allowedStep(step, tree + "\n… covered: stale", pick)).toThrow();
	});
	it("bounds pixels on all four sides and cannot switch input routes", () => {
		const area = { from: "Review", expect: "Preview", region: { x: 10, y: 15, width: 20, height: 30 } };
		const point = { action: "XY" as const, x: 29, y: 44 };
		expect(allowedStep(area, tree, point)).toEqual(point);
		for (const [x, y] of [
			[9, 15],
			[10, 14],
			[30, 15],
			[10, 45],
		] as const)
			expect(allowedStep(area, tree, { action: "XY", x, y })).toBeUndefined();
		expect(allowedStep(area, tree, pick)).toBeUndefined();
		expect(allowedStep(step, tree, point)).toBeUndefined();
	});
});
