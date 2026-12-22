// bun record.ts <log> <session file> <cwd> <cols> <rows> <omp command...>
// Records what omp writes for a session in a shown Orca pane of that size, without opening one.
// Its background color stays unknown (the console host keeps that answer from omp), so images with
// transparency are sent as they are.
import { PtySession } from "@oh-my-pi/pi-natives";

const [log = "", session = "", cwd = "", cols, rows, application = "omp", ...args] = process.argv.slice(2);
const pty = new PtySession();
const env = {
	...process.env,
	PI_TUI_WRITE_LOG: log,
	ORCA_PANE_KEY: "lab:1",
	ORCA_WORKTREE_ID: "lab",
	ORCA_IMAGE_PROTOCOL: "kitty",
	TERM_PROGRAM: "Orca",
	TERM: "xterm-256color",
	COLORTERM: "truecolor",
} as Record<string, string>;
const done = pty.startArgv({
	application,
	args: [...args, "--resume", session, "--no-tools"],
	cwd,
	env,
	cols: Number(cols),
	rows: Number(rows),
	timeoutMs: 170_000,
});

/** Tell that each image query the log holds from `from` on arrived. */
async function answer(from: number, to: number): Promise<void> {
	const output = await Bun.file(log).slice(from, to).text();
	for (const [, id] of output.matchAll(/\x1b_Ga=q,i=(\d+)/g)) pty.write(`\x1b_Gi=${id};OK\x1b\\`);
}

const start = Date.now();
let size = 0;
let grown = start;
while (Date.now() - start < 160_000 && (size < 50_000 || Date.now() - grown < 4000)) {
	await Bun.sleep(30);
	const file = Bun.file(log);
	const now = (await file.exists()) ? file.size : 0;
	if (now === size) continue;
	// A query cut in two at `size` is asked again.
	await answer(size, now);
	size = now;
	grown = Date.now();
}
pty.kill();
await Promise.race([done, Bun.sleep(3000)]);
console.log(`${size} bytes`);
process.exit(size > 50_000 ? 0 : 1);
