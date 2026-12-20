import { afterEach, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestRegistry, disposeTestSessions, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

it.each([true, false])("exposes persisted shared task context only as review data for coaching=%s", async coaching => {
	await using dir = await TempDir.create("omp-coach-context-");
	const shared = "Constraint: do not run builds. Verification belongs to the coordinator.";
	const registry = createTestRegistry().modelRegistry;
	const manager = SessionManager.create(dir.path(), dir.path());
	const file = manager.getSessionFile()!;

	function start(sessionManager: SessionManager) {
		const primary = createMockModel({ responses: [{ content: ["work complete"], stopReason: "stop" }] });
		const advisor = createMockModel({ responses: [{ content: [], stopReason: "stop" }] });
		const settings = Settings.isolated({ "compaction.enabled": false, "advisor.syncBacklog": "off" });
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: sonnet(), systemPrompt: ["worker"], tools: [] },
				convertToLlm,
				streamFn: primary.stream,
			}),
			sessionManager,
			settings,
			modelRegistry: registry,
			advisorStreamFn: advisor.stream,
			agentKind: "sub",
			advisorConfigs: [{ name: "Reviewer", scope: "subagent", coaching, tools: [], includeReasoning: false }],
		});
		onDispose(() => session.dispose());
		expect(session.setAdvisorEnabled(true)).toBe(true);
		return { session, advisor };
	}

	async function review(run: { session: AgentSession; advisor: MockModel }) {
		run.session.prepareForHeadlessAdvisorDrain();
		await run.session.prompt("perform assigned work");
		expect(await run.session.waitForAdvisorCatchup(2_000)).toBe(true);
		expect(run.advisor.calls).toHaveLength(1);
		const request = run.advisor.calls[0]!.context;
		expect(JSON.stringify(request.systemPrompt)).not.toContain(shared);
		expect(JSON.stringify(request.messages.filter(message => message.role !== "user"))).not.toContain(shared);
		if (coaching) {
			expect(JSON.stringify(request.messages.filter(message => message.role === "user"))).toContain(shared);
		} else {
			expect(JSON.stringify(request.messages)).not.toContain(shared);
		}
	}

	// Spawn records the contract after constructing/enabling the session.
	const launched = start(manager);
	manager.appendSessionInit({ systemPrompt: ["worker"], task: "perform assigned work", context: shared, tools: [] });
	await review(launched);
	await launched.session.dispose();

	// Warm and cold revival both rebuild from the reopened persisted session contract.
	const reopened = await SessionManager.open(file);
	const revived = start(reopened);
	await review(revived);
	await revived.session.dispose();
});
