import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AgentMessage, type AgentToolContext, agentLoop } from "@oh-my-pi/pi-agent-core";
import type { Message, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";

const cell = (id: string, code: string): ToolCall => ({
	type: "toolCall",
	id,
	name: "eval",
	arguments: { language: "js", code },
});

/** Runs one message of cells through the real loop; a cell whose code is `fail` exits with an error. */
async function runCells(cells: ToolCall[]): Promise<{ ran: string[]; results: ToolResultMessage[] }> {
	const ran: string[] = [];
	vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async (code: string) => {
		ran.push(code);
		return {
			output: code,
			exitCode: code === "fail" ? 1 : 0,
			cancelled: false,
			truncated: false,
			artifactId: undefined,
			totalLines: 1,
			totalBytes: code.length,
			outputLines: 1,
			outputBytes: code.length,
			displayOutputs: [],
		};
	}) as never);
	const session = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
	} satisfies ToolSession;
	const mock = createMockModel({ responses: [{ content: cells }, { content: ["done"] }] });
	const stream = agentLoop(
		[{ role: "user", content: "Run the cells", timestamp: Date.now() }],
		{ systemPrompt: [""], messages: [], tools: [new EvalTool(session)] },
		{
			model: mock.model,
			convertToLlm: (all: AgentMessage[]) =>
				all.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		},
		undefined,
		mock.stream,
	);
	const results = (await stream.result()).filter((m): m is ToolResultMessage => m.role === "toolResult");
	return { ran, results };
}

describe("eval cells of one message", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stop at the first failure: the cells queued behind it never run", async () => {
		const { ran, results } = await runCells([
			cell("a", "first"),
			cell("b", "fail"),
			cell("c", "third"),
			cell("d", "fourth"),
		]);
		expect(ran).toEqual(["first", "fail"]);
		expect(results.map(result => result.isError)).toEqual([false, true, true, true]);
		for (const skipped of results.slice(2)) {
			expect(JSON.stringify(skipped.content)).toContain("Not run");
		}
	});

	it("all run in order while none fails", async () => {
		const { ran, results } = await runCells([cell("a", "first"), cell("b", "second")]);
		expect(ran).toEqual(["first", "second"]);
		expect(results.map(result => result.isError)).toEqual([false, false]);
	});
});
