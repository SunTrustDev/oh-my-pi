import { expect, it } from "bun:test";
import { ImageLiveness } from "@oh-my-pi/pi-tui/driver/images/liveness";
import { FakeClock } from "../driver-io/fake-clock";

/** A terminal pane answering graphics queries after `latency`, but only those written while it is visible. */
function pane(latency = 5) {
	const clock = new FakeClock();
	const state = { visible: true, latency, asked: 0, restored: 0 };
	const liveness = new ImageLiveness({
		ask: () => {
			state.asked++;
			if (state.visible) clock.schedule(state.latency, () => liveness.answered());
		},
		restore: () => {
			state.restored++;
			// A restore is output too.
			liveness.wrote();
		},
		schedule: (ms, run) => clock.schedule(ms, run),
	});
	return { clock, state, liveness };
}

it("restores once after a pane that lost output is shown again", () => {
	const { clock, state, liveness } = pane();
	state.visible = false;
	liveness.wrote();
	clock.advance(60_000);
	expect(state.restored).toBe(0);
	state.visible = true;
	clock.advance(1500);
	expect(state.restored).toBe(1);
	clock.advance(60_000);
	expect(state.restored).toBe(1);
});

it("restores when the pane was hidden and shown between two repeats", () => {
	const { clock, state, liveness } = pane();
	state.visible = false;
	liveness.wrote();
	clock.advance(300);
	state.visible = true;
	clock.advance(1500);
	expect(state.restored).toBe(1);
});

it("does not restore, or loop, when a visible terminal answers every query seconds late", () => {
	const { clock, state, liveness } = pane(3000);
	liveness.wrote();
	clock.advance(60_000);
	expect(state.restored).toBe(0);
});

it("goes quiet once output stops and asks again for output written while a reply was due", () => {
	const { clock, state, liveness } = pane(100);
	liveness.wrote();
	clock.advance(300);
	liveness.wrote();
	state.visible = false;
	clock.advance(5000);
	state.visible = true;
	clock.advance(1500);
	expect(state.restored).toBe(1);
	const asked = state.asked;
	clock.advance(60_000);
	expect(state.asked - asked).toBeLessThanOrEqual(1);
});

it("asks nothing after stop", () => {
	const { clock, state, liveness } = pane();
	liveness.wrote();
	liveness.stop();
	clock.advance(60_000);
	expect(state.asked).toBe(0);
});
