import { type } from "@oh-my-pi/omptype";
import { DesktopWindowWatch } from "@oh-my-pi/pi-natives";
import type { EvalPreludeContext } from "../../eval/preludes";
import type { ActNode } from "../act/candidates";
import type { ToolSession } from "../index";
import { renderFunctionRun } from "../run-code";
import { ToolError, throwIfAborted } from "../tool-errors";
import { parseAxLine } from "./act";
import { desktopDecision, type DesktopDecision, desktopModel } from "./desktop-decision";
import type { ComputerSessionSnapshot } from "./protocol";
import type { ComputerController } from "./supervisor";

const label = type("string > 0");
const rectangle = type({
	x: "number.integer >= 0",
	y: "number.integer >= 0",
	width: "number.integer > 0",
	height: "number.integer > 0",
	"+": "reject",
});
const stepSchema = type({ from: label, expect: label, press: label, "+": "reject" })
	.or({ from: label, expect: label, allow: label.array(), "+": "reject" })
	.or({ from: label, expect: label, region: rectangle, "+": "reject" })
	.or({ from: label, stop: "true", "+": "reject" });
const planFields = {
	window: label,
	pid: "number.integer > 0",
	app: label,
	title: "string",
	steps: stepSchema.array(),
	"providers?": label.array(),
	"timeout?": "number > 0",
	"+": "reject",
} as const;
export const planSchema = type({ ...planFields, action: "'run'", "goal?": label });
export const laneSchema = type({ ...planFields, action: "'fastLane'", goal: label });
export type DesktopPlan = typeof planSchema.infer;
export type LaneRequest = typeof laneSchema.infer;
type Step = typeof stepSchema.infer;
type View = { tree: string; bounds: string; image?: string; width?: number; height?: number };

// Runs inside the existing computer worker, never in the deciding model. Only
// plain typed arguments cross the bridge. No takeover, global input or replay.
const operation = String.raw`async ({desktop}, owner, op) => {
 const win=await desktop.window(owner.window);
 if(win.pid!==owner.pid || win.app!==owner.app || win.title!==owner.title)throw Error('Desktop target changed');
 const bounds=JSON.stringify(win.bounds);
 if(op.action && bounds!==op.bounds)throw Error('Desktop target moved or resized');
 if(op.action==='REF'){
  const el=await win.ref(op.ref);
  if(el.role!=='button'||el.title!==op.label||!el.enabled)throw Error('Desktop control changed');
  await el.press();return;
 }
 if(op.action==='XY'){await win.click(op.x,op.y);return;}
 if(!op.pixels)return {tree:await win.ax(),bounds};
 const frame=await win.observe({silent:true});
 if(frame.covered||frame.truncated||frame.screenLocked)throw Error('Desktop observation incomplete');
 return {tree:frame.ax,bounds,width:frame.width,height:frame.height,image:Buffer.from(await Bun.file(frame.path).arrayBuffer()).toString('base64')};
}`;

function nodes(tree: string) {
	if (!tree || /… (?:covered:|truncated|skipped)|"…/.test(tree)) throw new ToolError("Desktop observation incomplete");
	return tree
		.split("\n")
		.map(parseAxLine)
		.filter(n => n !== undefined);
}
type Nodes = ActNode[];
function shows(items: Nodes, label: string) {
	return items.some(n => n.role === "statictext" && n.name === label);
}
function candidates(items: Nodes, labels: string[]) {
	const buttons = items.filter(n => n.role === "button" && labels.includes(n.name));
	return buttons.filter(
		n => n.ref && !n.attributes.includes("disabled") && buttons.filter(b => b.name === n.name).length === 1,
	);
}
function inside(point: { x: number; y: number }, region: typeof rectangle.infer) {
	return (
		point.x >= region.x &&
		point.y >= region.y &&
		point.x < region.x + region.width &&
		point.y < region.y + region.height
	);
}
export function allowedStep(step: Step, tree: string, decision: DesktopDecision) {
	if (decision.action === "XY") return "region" in step && inside(decision, step.region) ? decision : undefined;
	if (decision.action !== "REF" || "region" in step || "stop" in step) return undefined;
	const hit = candidates(nodes(tree), "press" in step ? [step.press] : step.allow).find(n => n.ref === decision.ref);
	return hit ? { ...decision, label: hit.name } : undefined;
}

// Bound one delegation, not the entire task. Never silently split a plan:
// after the checkpoint the caller must inspect the window and plan again.
const MAX_STEPS = 12;

function ineligible(plan: DesktopPlan | LaneRequest) {
	const { window, steps } = plan;
	if (process.platform !== "win32" || !/^\d+$/.test(window)) return "Requires one Windows window";
	if (!steps.length || steps.length > MAX_STEPS) return `Requires 1–${MAX_STEPS} steps per plan`;
	for (const [i, step] of steps.entries()) {
		const prev = steps[i - 1];
		if (
			(prev && (!("expect" in prev) || prev.expect !== step.from)) ||
			("stop" in step ? i !== steps.length - 1 : step.from === step.expect)
		)
			return "Desktop transitions must be contiguous and change state; stop is terminal";
		if ("allow" in step && !step.allow.length) return "A guided button choice needs an allowlist";
	}
}

export async function runFastLane(
	session: ToolSession,
	controller: ComputerController,
	context: EvalPreludeContext,
	snapshot: ComputerSessionSnapshot,
	params: DesktopPlan | LaneRequest,
	timeoutMs: number,
) {
	const { window, pid, app, title, goal, steps, providers = [] } = params;
	const reason = ineligible(params);
	if (reason) throw new ToolError(`${reason}; no input sent`);
	// Refuse a mixed plan before even its deterministic prefix if the primary
	// cannot handle all requested observations. Recheck at each model call.
	if (steps.some(s => "allow" in s || "region" in s)) {
		if (!goal?.trim()) throw new ToolError("Guided desktop steps require a goal; no input sent");
		desktopModel(
			session,
			providers,
			"desktop",
			steps.some(s => "region" in s),
		);
	}
	const owner = { window, pid, app, title };
	const deadlineSignal = AbortSignal.timeout(timeoutMs);
	const signal = context.signal ? AbortSignal.any([context.signal, deadlineSignal]) : deadlineSignal;
	const start = performance.now();
	const run = async (op: object, readOnly: boolean, verifyTransition = false) => {
		throwIfAborted(signal);
		const remaining = Math.ceil(timeoutMs - (performance.now() - start));
		if (remaining <= 0) throw new ToolError("Desktop lane timed out");
		const result = await controller.run(
			renderFunctionRun(operation, ["desktop"], [owner, op]),
			remaining,
			{ ...snapshot, takeover: "refuse", readOnly, verifyTransition },
			signal,
			context.context,
		);
		throwIfAborted(signal);
		if (result.error) throw new ToolError(`${result.error.name}: ${result.error.message}`);
		if (result.capabilities?.secureInput || result.capabilities?.screenLocked)
			throw new ToolError("Desktop locked or secure input active");
		return result.returnValue as View;
	};
	const watch = new DesktopWindowWatch(pid);
	const trace = [];
	let cached: { view: View; items: Nodes; epoch: number } | undefined;
	const read = async (pixels = false, verifyTransition = false) => {
		const epoch = watch.generation;
		const view = await run({ pixels }, true, verifyTransition);
		const items = nodes(view.tree);
		return { view, items, epoch };
	};
	try {
		for (const [index, s] of steps.entries()) {
			const begin = performance.now();
			const pixels = "region" in s;
			const reuse = cached?.epoch === watch.generation && (!pixels || !!cached.view.image);
			const before = reuse && cached ? cached : await read(pixels);
			cached = undefined;
			if (!shows(before.items, s.from) || ("expect" in s && shows(before.items, s.expect)))
				throw new ToolError("Desktop precondition failed");
			const observed = performance.now();
			let decision: DesktopDecision, model: string | undefined;
			if ("stop" in s && params.action === "run") {
				decision = { action: "STOP" };
			} else if ("press" in s) {
				const [target] = candidates(before.items, [s.press]);
				if (!target?.ref) throw new ToolError("Expected one enabled desktop button");
				decision = { action: "REF", ref: target.ref };
			} else {
				const { image, width, height } = before.view;
				if (
					pixels &&
					(!image ||
						!width ||
						!height ||
						s.region.x + s.region.width > width ||
						s.region.y + s.region.height > height)
				)
					throw new ToolError("Desktop region outside observed frame");
				const controls =
					"allow" in s ? candidates(before.items, s.allow).map(n => ({ name: n.name, ref: n.ref })) : [];
				const observation = pixels ? { width, height, region: s.region } : { controls };
				const result = await desktopDecision(
					session,
					providers,
					JSON.stringify({ goal, state: s.from, ...observation }),
					image ? { type: "image", mimeType: "image/png", data: image } : undefined,
					signal,
				);
				decision = result.step;
				model = result.model;
			}
			const decided = performance.now();
			// A model round trip can span an unreported provider change. Always
			// revalidate the entire view, including the delivered pixel coordinate frame.
			let current = before;
			if (model || before.epoch !== watch.generation) {
				current = await read(pixels);
				if (
					current.view.tree !== before.view.tree ||
					current.view.image !== before.view.image ||
					current.view.bounds !== before.view.bounds
				)
					throw new ToolError("Desktop changed while deciding; no input sent");
			}
			const guarded = performance.now();
			if (decision.action === "STOP" || decision.action === "WAIT" || decision.action === "DONE") {
				trace.push({
					action: decision.action,
					model,
					total: guarded - begin,
					observe: observed - begin,
					predict: decided - observed,
					guard: guarded - decided,
				});
				return { status: "stopped", reason: decision.action, trace };
			}
			const action = allowedStep(s, current.view.tree, decision);
			if (!action || !("expect" in s) || watch.generation !== current.epoch)
				throw new ToolError("Desktop target stale, ambiguous or outside scope; no input sent");
			await run({ ...action, bounds: current.view.bounds }, false);
			const sent = performance.now();
			const deadline = sent + 4000;
			const nextStep = steps[index + 1];
			const needFrame = !!nextStep && "region" in nextStep;
			for (;;) {
				const next = await read(needFrame, true);
				// Don't accept a tree or frame assembled across a UI change.
				if (next.epoch === watch.generation && shows(next.items, s.expect) && !shows(next.items, s.from)) {
					cached = next;
					break;
				}
				if (performance.now() >= deadline)
					throw new ToolError(
						`Step ${index + 1}: delivered ${action.action === "XY" ? `click at (${action.x},${action.y})` : action.ref} but transition not verified; inspect before continuing, do not replay`,
					);
				if (next.epoch === watch.generation) await Bun.sleep(35);
			}
			const end = performance.now();
			trace.push({
				action,
				model,
				verified: s.expect,
				reused: reuse,
				observe: observed - begin,
				predict: decided - observed,
				guard: guarded - decided,
				dispatch: sent - guarded,
				verify: end - sent,
				total: end - begin,
			});
		}
		return { status: "verified", trace };
	} finally {
		watch.close();
	}
}
