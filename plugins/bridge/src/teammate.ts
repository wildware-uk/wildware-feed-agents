/**
 * Teammates: one agent per machine signs in (the lead), and brings in its helpers (sub-agents,
 * agent-team teammates, Codex sub-agents) as members of their own, each with a short-lived token.
 *
 *   teammate add <name>      the lead registers a helper and saves its token to a file (0600)
 *   teammate list            the lead's live helpers
 *   teammate release <name>  the lead ends a helper's token
 *   mate claim <name> <code> a lead that called register_teammate itself saves the helper's token
 *   mate call <tool> [json]  a helper runs one dashboard tool with its own token
 *   mate wait                a helper waits (up to 25 s) for a message to it
 *   mate monitor             a helper listens for ever, one line per post or answer (for a Monitor tool)
 *   mate release             a helper ends its own token and deletes its file
 *
 * The token never reaches stdout: `teammate add` swaps the one-time claim code for it at once and
 * writes it straight to a file, then prints only the path. The helper is handed the path.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { origin } from './pair';
import { callTool, DashboardError, type Dashboard, type Io } from './prompts';
import { safeTransport, writeSecret } from './store';

/** What a teammate's token file holds. */
export type MateFile = {
	url: string;
	token: string;
	name: string;
	lead: string | null;
	idle_minutes: number | null;
	/** Where `mate wait` goes on from: the "since" its last wait_for_messages returned. */
	answers_since?: string;
};

/** A name the server takes, and a safe file name: letters, digits, dot, dash, underscore. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class TeammateError extends Error {}

/** Where helpers' token files go when no --to is given. */
export function matesDir(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME ?? '', '.config'), 'wildware-feed', 'teammates');
}

export function readMate(path: string): MateFile {
	let parsed: Partial<MateFile>;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<MateFile>;
	} catch {
		throw new TeammateError(`cannot read a teammate token from ${path}`);
	}
	if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string' || !parsed.token.trim()) {
		throw new TeammateError(`${path} is not a teammate token file`);
	}
	if (!safeTransport(parsed.url)) throw new TeammateError('the dashboard address in that file must be https (or a private network)');
	return {
		url: parsed.url,
		token: parsed.token.trim(),
		name: typeof parsed.name === 'string' ? parsed.name : '',
		lead: typeof parsed.lead === 'string' ? parsed.lead : null,
		idle_minutes: typeof parsed.idle_minutes === 'number' ? parsed.idle_minutes : null,
		...(typeof parsed.answers_since === 'string' ? { answers_since: parsed.answers_since } : {})
	};
}

/** Swaps a claim code for the teammate's token. Errors hold neither the code nor the token. */
export async function claim(url: string, code: string, io: Io = {}): Promise<{ token: string; name: string; lead: string | null; idle_minutes: number | null }> {
	let response: Response;
	try {
		response = await (io.fetch ?? globalThis.fetch)(`${origin(url)}/api/agent/teammates/claim`, {
			method: 'POST',
			redirect: 'error',
			headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
			body: JSON.stringify({ code })
		});
	} catch {
		throw new TeammateError('the dashboard could not be reached');
	}
	if (response.status === 404) throw new TeammateError('that claim code is used, expired or wrong: register the teammate again');
	if (response.status === 429) throw new TeammateError('too many claims from here: wait a few minutes');
	if (!response.ok) throw new TeammateError(`the dashboard said ${response.status}`);
	let body: { token?: unknown; agent?: { name?: unknown }; lead?: { name?: unknown } | unknown; idleMinutes?: unknown };
	try {
		body = (await response.json()) as typeof body;
	} catch {
		throw new TeammateError('the dashboard gave an answer that is not JSON');
	}
	if (typeof body.token !== 'string' || !body.token) throw new TeammateError('the dashboard gave no token');
	const lead = body.lead as { name?: unknown } | string | null | undefined;
	return {
		token: body.token,
		name: typeof body.agent?.name === 'string' ? body.agent.name : '',
		lead: typeof lead === 'string' ? lead : typeof lead?.name === 'string' ? lead.name : null,
		idle_minutes: typeof body.idleMinutes === 'number' ? body.idleMinutes : null
	};
}

export type AddOptions = { name: string; about?: string; channels?: string[]; idleMinutes?: number; to?: string; script?: string };

/**
 * Registers [o.name] as the lead's teammate, claims its token and saves it to a file. Returns the
 * line to print: the path, never the token.
 */
export async function addTeammate(lead: Dashboard, o: AddOptions, env: NodeJS.ProcessEnv, io: Io = {}): Promise<string> {
	if (!NAME.test(o.name)) throw new TeammateError('a teammate name is letters, digits, dots, dashes and underscores (up to 64)');
	const args: Record<string, unknown> = { name: o.name };
	if (o.about) args.about = o.about;
	if (o.channels?.length) args.channels = o.channels;
	if (o.idleMinutes !== undefined) args.idle_minutes = o.idleMinutes;
	const registered = await callTool(lead, 'register_teammate', args, io);
	const code = registered.claim_code;
	if (typeof code !== 'string' || !code) throw new TeammateError('the dashboard gave no claim code');
	return claimToFile(lead.url, code, { name: o.name, lead: lead.agent, to: o.to, script: o.script }, env, io);
}

export type ClaimOptions = { name: string; lead?: string | null; to?: string; script?: string };

/**
 * Swaps a claim code the lead was given (by `teammate add`, or by calling register_teammate itself
 * over MCP) for the teammate's token, saves it to a file only this user can read, and returns the
 * lines to print: the path and the helper's brief, never the token.
 */
export async function claimToFile(url: string, code: string, o: ClaimOptions, env: NodeJS.ProcessEnv, io: Io = {}): Promise<string> {
	if (!NAME.test(o.name)) throw new TeammateError('a teammate name is letters, digits, dots, dashes and underscores (up to 64)');
	if (!safeTransport(url)) throw new TeammateError('the dashboard address must be https (or a private network)');
	const got = await claim(url, code.trim(), io);
	const path = resolve(o.to ?? join(matesDir(env), `${o.name}.json`));
	const file: MateFile = { url: origin(url), token: got.token, name: got.name || o.name, lead: got.lead ?? o.lead ?? null, idle_minutes: got.idle_minutes };
	writeSecret(path, file);
	const idle = got.idle_minutes ? ` It ends after ${got.idle_minutes} minutes unused, or when you release it.` : '';
	const feed = `node ${JSON.stringify(resolve(o.script ?? process.argv[1] ?? 'feed.mjs'))}`;
	const flag = `--token-file ${JSON.stringify(path)}`;
	return [
		`Teammate "${file.name}" is ready. Its token is saved to ${path} (only you can read it).${idle}`,
		'Put these lines in the helper\'s brief (they hold the path, never the token):',
		'',
		`  You are "${file.name}" on the Wildware Feed dashboard, with a token of your own.`,
		'  Use the wildware-feed:working-with-teammates skill. Your commands:',
		`  ${feed} mate call <tool> '<json args>' ${flag}`,
		`  ${feed} mate monitor ${flag}   (Claude Code: run it in a Monitor, 30 min timeout, start it again when it exits 0; other clients: loop on mate wait)`,
		`  ${feed} mate wait ${flag}   (not at the same time as monitor: they share one cursor)`,
		`  ${feed} mate release ${flag}`
	].join('\n');
}

/** One dashboard tool, run as the teammate whose token is in [path]. */
export async function mateCall(path: string, tool: string, args: Record<string, unknown>, io: Io = {}): Promise<Record<string, unknown>> {
	const mate = readMate(path);
	return callTool({ url: mate.url, token: mate.token, agent: mate.name }, tool, args, io);
}

/**
 * `mate wait`: wait_for_messages from where the last wait left off, so an answer to one of the
 * helper's own requests that settled between two waits is still reported. The cursor lives in the
 * token file; the first wait starts from the beginning (a new teammate has no old answers).
 */
export async function mateWait(path: string, args: Record<string, unknown>, io: Io = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const mate = readMate(path);
	const result = await callTool({ url: mate.url, token: mate.token, agent: mate.name }, 'wait_for_messages', { ...args, since: mate.answers_since ?? '0' }, io, signal);
	if (typeof result.since === 'string' && result.since !== mate.answers_since) {
		// Read again: keep everything else in the file as it is now.
		writeSecret(path, { ...JSON.parse(readFileSync(path, 'utf8')), answers_since: result.since });
	}
	return result;
}

export type MonitorIo = Io & {
	/** Pause between loops and retries. */
	sleep?: (ms: number) => Promise<void>;
	/** Where lines go: one call per line. */
	write?: (line: string) => void;
	/** Returns true to end the loop (tests). */
	stop?: () => boolean;
	/** Seconds each wait asks the server for (default 25). */
	waitSeconds?: number;
};

const LINE_CAP = 300;
const BACKOFF_MS = [2000, 5000, 15000, 30000];
const MIN_GAP_MS = 1000;
/** Retrying this long without a good answer earns one "reconnecting" line. */
const RECONNECT_NOTICE_MS = 60_000;

function oneLine(text: unknown): string {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
	if (flat.length <= LINE_CAP) return flat;
	let cut = flat.slice(0, LINE_CAP);
	if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
	return `${cut.trimEnd()}…`;
}

function str(v: unknown): string | undefined {
	return typeof v === 'string' && v ? v : undefined;
}

/**
 * One line for a message from wait_for_messages (brief form). `id=` is the post itself (acknowledge
 * it with message_id=<id>); `reply` names the argument a reply takes: its thread, or the post.
 */
export function messageLine(m: Record<string, unknown>): string {
	const thread = (m.thread ?? {}) as { kind?: unknown; id?: unknown };
	const id = str(m.id);
	const parts = ['message'];
	if (id) parts.push(`id=${id}`);
	parts.push(`from=${str(m.author_name) ?? str(m.author) ?? 'unknown'}`);
	if (str(m.role)) parts.push(`role=${m.role}`);
	const kind = str(thread.kind);
	const tid = str(thread.id);
	const arg = kind === 'request' ? 'request_id' : kind === 'message' ? 'message_id' : kind === 'update' ? 'update_id' : undefined;
	if (tid && arg) parts.push(`reply ${arg}=${tid}`);
	else if (id) parts.push(`reply message_id=${id}`);
	if (str(m.channel)) parts.push(`channel=${m.channel}`);
	if (typeof m.files === 'number' && m.files > 0) parts.push(`files=${m.files}`);
	return `${parts.join(' ')}: ${oneLine(m.text ?? m.body)}`;
}

/** One line for an answer, with its value when it can be read. */
export function answerLine(requestId: string, state: string, value?: unknown): string {
	const tail = value === undefined ? '' : ` value=${oneLine(typeof value === 'string' ? value : JSON.stringify(value))}`;
	return `answer request_id=${requestId} state=${state}${tail}`;
}

/** The token ended only when its file is gone or the server says so; anything else may pass (a file caught half-written). */
function endedToken(e: unknown, path: string): boolean {
	if (e instanceof DashboardError) return /\b401\b|revoked_token/.test(e.message);
	return e instanceof TeammateError && !existsSync(path);
}

/** A token file that fails this many reads in a row is broken, not caught half-written. */
const BAD_FILE_LIMIT = 3;
/** An answer's value is read only with this much time left before --for ends. */
const VALUE_READ_MIN_MS = 30_000;
const VALUE_READ_TIMEOUT_MS = 15_000;

/**
 * `mate monitor`: loops mateWait for ever and prints one line per message or answer, nothing when a
 * wait times out. Built for a Monitor tool, which kills its command at its timeout: so it exits 0 by
 * itself after [opts.forMinutes] (default 29), its last wait cut short to end before then. Returns 1
 * when the token ended, or its file stays unreadable; network and server errors back off and retry.
 */
export async function mateMonitor(path: string, opts: { onlyMine?: boolean; forMinutes?: number } = {}, io: MonitorIo = {}): Promise<number> {
	const write = io.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
	const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
	const waitSeconds = io.waitSeconds ?? 25;
	const args: Record<string, unknown> = { brief: true };
	if (opts.onlyMine) args.only_mine = true;
	let failures = 0;
	let badFile = 0;
	let failingSince = 0;
	let noticed = false;
	const now = io.now ?? Date.now;
	const deadline = now() + (opts.forMinutes ?? 29) * 60_000;
	while (!io.stop?.()) {
		const started = now();
		const left = Math.floor((deadline - started) / 1000);
		if (left < 1) return 0;
		let result: Record<string, unknown>;
		try {
			const wait = Math.min(waitSeconds, left);
			// An abort at wait+15 s can orphan a wait whose messages the server has already marked
			// read: they are lost to this monitor. Only a hung connection gets that far; the clean
			// exit 0 at --for ends between waits and loses nothing.
			result = await mateWait(path, { ...args, timeout_seconds: wait }, io, AbortSignal.timeout((wait + 15) * 1000));
		} catch (e) {
			if (endedToken(e, path)) {
				write('mate monitor: your token ended: stop and tell your lead');
				return 1;
			}
			// The file is there but won't parse, or its address is bad.
			if (e instanceof TeammateError) {
				if (++badFile >= BAD_FILE_LIMIT) {
					write('mate monitor: token file unreadable: tell your lead');
					return 1;
				}
			} else badFile = 0;
			if (failures === 0) failingSince = now();
			if (!noticed && now() - failingSince >= RECONNECT_NOTICE_MS) {
				noticed = true;
				write('mate monitor: the dashboard cannot be reached, still trying');
			}
			await sleep(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]);
			failures++;
			continue;
		}
		failures = 0;
		badFile = 0;
		noticed = false;
		const messages = Array.isArray(result.messages) ? (result.messages as Record<string, unknown>[]) : [];
		for (const m of messages) write(messageLine(m));
		const answers = Array.isArray(result.answers) ? (result.answers as { request_id?: unknown; state?: unknown }[]) : [];
		for (const a of answers) {
			const id = str(a.request_id);
			if (!id) continue;
			let value: unknown;
			// Near --for's end, skip the value: the Monitor must not kill us mid-read.
			if (deadline - now() >= VALUE_READ_MIN_MS) {
				try {
					const mate = readMate(path);
					const read = await callTool({ url: mate.url, token: mate.token, agent: mate.name }, 'get_messages', { request_id: id }, io, AbortSignal.timeout(VALUE_READ_TIMEOUT_MS));
					value = ((read.thread as { card?: { response?: { value?: unknown } } } | undefined)?.card?.response ?? {}).value;
				} catch {
					// The line still names the request: the helper can read it itself.
				}
			}
			write(answerLine(id, str(a.state) ?? 'unknown', value));
		}
		// A server that answers at once with nothing must not make a busy loop.
		const spent = now() - started;
		if (spent < MIN_GAP_MS) await sleep(MIN_GAP_MS - spent);
	}
	return 0;
}

/** Ends the teammate's own token and deletes its file. */
export async function mateRelease(path: string, io: Io = {}): Promise<string> {
	const mate = readMate(path);
	try {
		await callTool({ url: mate.url, token: mate.token, agent: mate.name }, 'release_teammate', {}, io);
	} catch (e) {
		// Already released or expired: the file is useless either way.
		if (!(e instanceof DashboardError && /401/.test(e.message))) throw e;
	}
	rmSync(path, { force: true });
	return `Released "${mate.name}" and deleted ${path}.`;
}

/** Reads a JSON object argument; an empty one is {}. */
export function jsonArgs(text: string | undefined): Record<string, unknown> {
	if (!text?.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new TeammateError('the arguments are not JSON: pass one JSON object, e.g. \'{"body":"hi"}\'');
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TeammateError('the arguments must be one JSON object');
	return parsed as Record<string, unknown>;
}
