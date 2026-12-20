import { expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AdviseTool } from "../../src/advisor/advise-tool";
import { coachingSnapshot, hasBlockerEvidence } from "../../src/advisor/coaching";

function parent(body: string): AgentMessage {
	return { role: "user", parentIrc: { from: "Main", body }, content: body, timestamp: 1 };
}
function result(toolName: string, isError = false, details = {}): AgentMessage {
	return {
		role: "toolResult", toolName, toolCallId: toolName, timestamp: 2, isError, details,
		content: [{ type: "text", text: "return ptr->value;" }],
	};
}

it("honors queued and consumed coordinator orders, then allows a newer assignment", () => {
	const messages: AgentMessage[] = [result("read")];
	let queued = false;
	const snapshot = () => coachingSnapshot(messages, () => messages, () => queued);
	const original = snapshot();
	queued = true;
	expect(original.current()).toBeFalse();
	queued = false;
	messages.push(parent("Thanks; stop. I own the transport meter. No edits."));
	expect(original.current()).toBeFalse();
	expect(snapshot().current()).toBeFalse();
	messages.push(parent("Resume. I own tests."));
	expect(snapshot().parent).toBe("Resume. I own tests.");
	expect(snapshot().current()).toBeTrue();
});

it.each([true, false])("discards a superseded pending note at continuing=%s and accepts fresh evidence", async continuing => {
	const messages = [result("read")];
	const review = () => coachingSnapshot(messages.map(m => ({ ...m })), () => messages, () => false);
	let snapshot = review();
	const delivered: string[] = [];
	const send = (note: string) => delivered.push(note);
	const tool = new AdviseTool(send, undefined, send, () => ({ current: snapshot.current, proven: note => hasBlockerEvidence(note, messages) }));
	const advice = { severity: "concern" as const, note: "Null dereference in getter." };
	tool.beginUpdate(true);
	await tool.execute("a", advice);
	messages.push(result("write", false, { touchesNoFiles: true }), result("edit", true));
	expect(snapshot.current()).toBeTrue();
	messages.push(result("edit"));
	if (continuing) tool.flushCoachingConcerns();
	else tool.flushDeferredNotes();
	await tool.execute("b", { severity: "blocker", note: "Unsafe `return ptr->value;`" });
	expect(delivered).toEqual([]);
	snapshot = review();
	tool.beginUpdate(false);
	await tool.execute("c", advice);
	expect(delivered).toEqual([advice.note]);
});

it("does not wake a worker on unverified process claims or invented code", async () => {
	const batch = [parent("No builds or tests"), result("read")];
	const delivered: string[] = [];
	const tool = new AdviseTool(note => delivered.push(note), undefined, undefined, () => ({
		current: () => true, proven: note => hasBlockerEvidence(note, batch),
	}));
	const block = (note: string) => tool.execute("b", { severity: "blocker", note });
	await block("No verification; run tests.");
	await block("`No builds or tests` is not enough.");
	await block("`free(ptr)` is called twice.");
	const defect = "`return ptr->value;` dereferences a null pointer on failure. Guard it.";
	await block(defect);
	expect(delivered).toEqual([defect]);
});
