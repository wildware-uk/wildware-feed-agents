/**
 * The dashboard as a **doorbell for Codex**.
 *
 * Claude Code sessions are pushed messages by the channel or the monitor. Codex
 * has neither. It does have `codex queue`, which drops a message into a named,
 * running session, and a turn starts by itself. So this is the same bridge with
 * a third mouth: `runBridge` does the reading, the backoff and the deciding, and
 * `notify` runs `codex queue` instead of writing a line.
 *
 * ```
 *   dashboard ──SSE /api/agent/stream──▶ doorbell (this file) ──codex queue──▶ Codex session
 * ```
 *
 * Like the monitor, one notification is one line ({@link oneLine}), and it carries
 * no ids: the line tells Codex to call `get_messages` and answer in the thread.
 *
 * Nothing here may crash the loop. A missing `codex` binary or a failed queue is
 * logged to stderr and the next event gets a fresh try.
 */
import { execFile } from 'node:child_process';
import { runBridge } from './bridge';
import { oneLine } from './monitor';

/** What Codex is told after the line, so it reads and answers on the dashboard. */
export const CODEX_SUFFIX = 'Call get_messages and answer in its thread.';

/** How long one `codex queue` may take before it is given up on. */
export const QUEUE_TIMEOUT_MS = 8_000;

/** Runs a program with an argv array, never a shell. Resolves with the exit code, or an error. */
export type Run = (file: string, args: string[]) => Promise<{ code: number; stderr: string }>;

export const defaultRun: Run = (file, args) =>
	new Promise((resolve) => {
		execFile(file, args, { timeout: QUEUE_TIMEOUT_MS, windowsHide: true }, (error, _stdout, stderr) => {
			if (!error) return resolve({ code: 0, stderr });
			const code = typeof error.code === 'number' ? error.code : 1;
			resolve({ code, stderr: stderr || error.message });
		});
	});

/** The argv for one notification. */
export function queueArgs(thread: string, content: string): string[] {
	return ['queue', '--thread', thread, '--message', `${oneLine(content)} ${CODEX_SUFFIX}`];
}

export type DoorbellOptions = {
	baseUrl: string;
	token: string;
	/** The Codex session name (or id) to ring. */
	thread: string;
	/** The Codex program. Defaults to `codex`. */
	codex?: string;
	/** Test seam: how a program runs. */
	run?: Run;
	/** Test seam: diagnostics. Defaults to stderr. */
	log?: (message: string) => void;
	fetch?: typeof globalThis.fetch;
	sleep?: (ms: number) => Promise<void>;
	signal?: AbortSignal;
};

/** Read the dashboard until stopped, running one `codex queue` per event. */
export async function runDoorbell(options: DoorbellOptions): Promise<void> {
	const run = options.run ?? defaultRun;
	const codex = options.codex ?? 'codex';
	const log =
		options.log ?? ((message: string) => process.stderr.write(`agent-dashboard doorbell: ${message}\n`));

	await runBridge({
		baseUrl: options.baseUrl,
		token: options.token,
		fetch: options.fetch,
		sleep: options.sleep,
		signal: options.signal,
		log,
		notify: async (content) => {
			try {
				const { code, stderr } = await run(codex, queueArgs(options.thread, content));
				if (code !== 0) {
					log(`codex queue failed (exit ${code}): ${stderr.trim().split('\n')[0] ?? ''}`);
				}
			} catch (e) {
				log(`codex queue failed: ${e instanceof Error ? e.message : 'unknown error'}`);
			}
		}
	});
}
