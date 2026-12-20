import type { AgentMessage } from "@oh-my-pi/pi-agent-core";

function parentBody(message: AgentMessage): string | undefined {
	return message.role === "user" ? message.parentIrc?.body : undefined;
}

// Only a real parent steer can stop coaching, never a tool result or quoted IRC tag.
const stopOrder = /(?:^|[.!?;\n]\s*)(?:please\s+)?(?:stop(?:\s+(?:now|here|working))?|no further (?:work|edits|changes)(?: needed(?: from you)?)?|fermati|non fare altro)\s*[.!;:]?(?:\s*$|[.!;:]\s)/im;

export interface CoachingSnapshot {
	parent?: string;
	current(): boolean;
}

/** A held delta can be a shallow copy. Anchor to the reviewed event, not to the
 * current turn when a slow or queued review finally starts. */
export function coachingSnapshot(
	batch: readonly AgentMessage[],
	messages: () => readonly AgentMessage[],
	hasPendingParent: () => boolean,
): CoachingSnapshot {
	const anchor = batch.at(-1);
	const history = messages();
	const index = history.findLastIndex(message => {
		if (message === anchor) return true;
		if (!anchor || message.role !== anchor.role || !("timestamp" in message) || !("timestamp" in anchor)) return false;
		if (message.timestamp !== anchor.timestamp) return false;
		return message.role !== "toolResult" || (anchor.role === "toolResult" && message.toolCallId === anchor.toolCallId);
	});
	let parent: string | undefined;
	for (let i = index; i >= 0; i--) {
		parent = parentBody(history[i]!);
		if (parent !== undefined) break;
	}
	const stopped = parent !== undefined && stopOrder.test(parent);
	const boundary = history[index];
	return {
		parent,
		current(): boolean {
			const live = messages();
			if (stopped || hasPendingParent() || !boundary || live[index] !== boundary) return false;
			for (let i = index + 1; i < live.length; i++) {
				const message = live[i]!;
				if (parentBody(message) !== undefined) return false;
				if (message.role !== "toolResult" || message.isError) continue;
				if (message.toolName === "edit" || message.toolName === "ast_edit") return false;
				if (message.toolName === "write" && !(message.details as { touchesNoFiles?: boolean } | undefined)?.touchesNoFiles) return false;
			}
			return true;
		},
	};
}

/** Require a literal implementation or failure excerpt, not a quotation from the assignment or handoff. */
export function hasBlockerEvidence(note: string, batch: readonly AgentMessage[]): boolean {
	for (const [, quote] of note.matchAll(/`([^`\n]+)`/g)) {
		if (!quote || quote.trim().length < 8) continue;
		for (const message of batch) {
			if (message.role === "toolResult" && (message.isError || message.toolName === "read" || message.toolName === "grep") &&
				message.content.some(part => part.type === "text" && part.text.includes(quote))) return true;
			if (message.role !== "assistant") continue;
			for (const part of message.content) {
				if (part.type !== "toolCall" || (part.name !== "edit" && part.name !== "write")) continue;
				if (part.name === "write" && String(part.arguments.path).startsWith("agent://")) continue;
				const text = part.name === "edit" ? part.arguments.input : part.arguments.content;
				if (typeof text === "string" && text.includes(quote)) return true;
			}
		}
	}
	return false;
}
