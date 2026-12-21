/**
 * `bin/feed.mjs`: everything the plugin runs except the channel, as subcommands.
 *
 *   headers       the MCP header helper: prints {"Authorization": "Bearer …"}
 *   session-start the SessionStart hook: saves settings, prints the reminder
 *   monitor       the background monitor (one line per event on stdout)
 *   codex         a doorbell for Codex: nudges a named Codex session when dashboard work arrives
 *   codex install keep that doorbell running (systemd user service, or launchd on macOS)
 *   pair start    ask the owner to let this project join, print the code
 *   pair wait     wait for their decision and save the token
 *   status        say whether this project is paired, and as whom
 *   forget        drop this project's token
 *   secret get    fetch a secret straight into a file (0600); prints only "saved …"
 *   secret put    hand a file to the owner as a secret; prints only "saved …"
 *   prompt        the PermissionRequest hook: asks the owner on the dashboard too (./prompts.ts)
 *   refused       the Stop, SubagentStop and PermissionDenied hooks: lists refused tool calls
 *   skills sync|status|push|off|on   the team's shared skills on this machine (./skills.ts)
 *   skills hook   Codex's SessionStart hook: syncs, and prints nothing
 *   teammate add|list|release   the lead brings in a helper with its own short-lived token (./teammate.ts)
 *   mate claim|call|wait|monitor|release  claim a code into a token file; a helper uses that token: run a tool, wait, listen for ever, end it
 *
 * Every command takes `--data <plugin data dir>` and `--project <dir>`; the
 * plugin's own files pass `${CLAUDE_PLUGIN_DATA}` and `${CLAUDE_PROJECT_DIR}`.
 * Without `--data`, an installed copy finds its own data folder (see
 * [dataDirFor]), so an agent that has only just installed the plugin can pair
 * before anything reloads it.
 */
import { parseArgs } from 'node:util';
import { basename, dirname, join, resolve } from 'node:path';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { safeTransport, sameOrigin, Store, writeSecret, type Resolved } from './store';
import { startPairing, waitForPairing } from './pair';
import { channelIsLive, CLAIM_EVERY_MS } from './claim';
import { runMonitor } from './monitor';
import { realFolder, runDoorbell } from './codex';
import { installDoorbell } from './codex-install';
import { parseEndpoint } from './codex-rpc';
import { homedir } from 'node:os';
import { getSecret, putSecret, SecretError } from './secret';
import { watch } from './follow';
import { describeStatus, describeSync, pushSkill, setSkillsOff, skillsOff, syncSkills } from './skills';
import { callTool, permissionPrompt, promptsOn, reportRefusals, type Dashboard, type HookInput } from './prompts';
import { addTeammate, claimToFile, jsonArgs, matesDir, mateCall, mateMonitor, mateRelease, mateWait } from './teammate';

/**
 * What the hook saves for the monitor. No token: that is in the store.
 *
 * No channel list either: what an agent hears is decided by the server alone
 * (what it follows). A file saved by an older plugin may still carry a
 * `projects` field; it is ignored.
 */
export type Settings = {
	url: string | null;
	monitor: 'auto' | 'off';
	/** Only there when shared skills are switched off by the plugin's option. */
	skills?: 'off';
};

/** The plugin's options, from the hook's environment, falling back to `AGENT_DASHBOARD_*`. */
export function settingsFrom(env: NodeJS.ProcessEnv): Settings {
	const pick = (option: string, fallback: string) =>
		env[`CLAUDE_PLUGIN_OPTION_${option}`]?.trim() || env[fallback]?.trim() || '';
	const url = pick('DASHBOARD_URL', 'AGENT_DASHBOARD_URL').replace(/\/+$/, '').replace(/\/mcp$/, '');
	const monitor = pick('MONITOR', 'AGENT_DASHBOARD_MONITOR').toLowerCase() === 'off' ? 'off' : 'auto';
	const skills = pick('SKILLS', 'AGENT_DASHBOARD_SKILLS').toLowerCase() === 'off';
	return { url: url || null, monitor, ...(skills && { skills: 'off' as const }) };
}

export function readSettings(store: Store): Settings | null {
	try {
		const parsed = JSON.parse(readFileSync(store.connectionPath, 'utf8')) as Partial<Settings>;
		return {
			url: typeof parsed.url === 'string' ? parsed.url : null,
			monitor: parsed.monitor === 'off' ? 'off' : 'auto',
			...(parsed.skills === 'off' && { skills: 'off' as const })
		};
	} catch {
		return null;
	}
}

/**
 * The SessionStart hook. Returns what to print, which becomes context.
 *
 * Silent when the plugin has no dashboard URL: an owner who installed it and
 * has not set it up yet has not asked for a reminder in every session.
 */
export function sessionStart(store: Store, env: NodeJS.ProcessEnv): string {
	const settings = settingsFrom(env);
	try {
		writeSecret(store.connectionPath, settings);
		store.saveOptionToken(env.CLAUDE_PLUGIN_OPTION_AGENT_TOKEN, settings.url);
	} catch {
		// A read-only data folder costs the monitor, not the session.
	}

	if (!settings.url) return '';

	const token = store.resolve(env, settings.url);
	if (!token) {
		return [
			`Wildware Feed: this project is not connected to the dashboard at ${settings.url} yet.`,
			'If the owner asks you to connect, or wants you on the dashboard, use the',
			'wildware-feed:connecting-to-the-feed skill. It pairs this project with their approval.'
		].join('\n');
	}

	const who = token.name ? ` as "${token.name}"` : '';
	return [
		`Wildware Feed: your owner may be watching this run at ${settings.url}${who}.`,
		'Run each dashboard tool with call_tool({name, arguments}); list_tools finds any you lack.',
		'register_session first, heartbeat on its interval, end_session when done. Acknowledge each',
		'owner message (read, thinking, done) and reply in its thread with post_message. Ask with',
		'request_input, never guess, then carry on: the answer comes as a channel event; a timeout is not a yes.',
		'Talk only through the feed tools, and in this terminal answer only your user. Before an @mention, list_members. Skill: wildware-feed:working-with-the-feed.'
	].join('\n');
}

/**
 * Whether shared skills are off for this project: by its own option, which only the hook sees and
 * saves, by the environment, or by `skills off`.
 */
export const skillsAreOff = (store: Store, env: NodeJS.ProcessEnv): boolean => skillsOff(env) || readSettings(store)?.skills === 'off';

/** Claude Code gives the hook ten seconds. A sync cut off here is finished by the channel or the monitor. */
const HOOK_SYNC_MS = 4_000;

/**
 * The SessionStart hook with shared skills synced first.
 *
 * Claude Code has already looked for skills by the time this runs, and watches a skills folder
 * only if it was there. So when anything was written, the text goes inside the JSON form of a
 * hook's answer, whose `reloadSkills` makes it look again before the first prompt. Otherwise the
 * text is printed plain, as ever.
 */
export async function sessionStartWithSkills(
	store: Store,
	env: NodeJS.ProcessEnv,
	{ fetch, budgetMs = HOOK_SYNC_MS }: { fetch?: typeof globalThis.fetch; budgetMs?: number } = {}
): Promise<string> {
	const text = sessionStart(store, env);
	const url = settingsFrom(env).url;
	const token = url ? store.resolve(env, url) : null;
	if (!url || !token || skillsAreOff(store, env)) return text;
	const report = await syncSkills({ baseUrl: url, token: token.token, env, fetch, deadline: Date.now() + budgetMs, lockWaitMs: 1_000 });
	if (!report.changed && !report.moved && !report.again) return text;
	return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text, reloadSkills: true } });
}

/** The header helper's output: a bearer token for this project, or nothing. */
export function headers(store: Store, env: NodeJS.ProcessEnv): Record<string, string> {
	const token = store.resolve(env, env.CLAUDE_CODE_MCP_SERVER_URL);
	return token ? { Authorization: `Bearer ${token.token}` } : {};
}

/** What the monitor and channel need, or null while something is missing. */
export function connection(store: Store, env: NodeJS.ProcessEnv): { url: string; token: string; monitor: 'auto' | 'off' } | null {
	const saved = readSettings(store);
	const url = env.AGENT_DASHBOARD_URL?.trim() || saved?.url;
	const monitor = (env.AGENT_DASHBOARD_MONITOR ?? saved?.monitor ?? 'auto').toLowerCase() === 'off' ? 'off' : 'auto';
	if (!url) return null;
	const token = store.resolve(env, url);
	if (!token) return null;
	return { url, token: token.token, monitor };
}

/**
 * Where the prompt hooks ask, and as whom: the dashboard this plugin is set up for and this
 * project's token for it. Null when prompts are off, or the project is not paired.
 */
export function promptTarget(store: Store, env: NodeJS.ProcessEnv): Dashboard | null {
	if (!promptsOn(env)) return null;
	const url = settingsFrom(env).url || env.AGENT_DASHBOARD_URL?.trim() || readSettings(store)?.url;
	if (!url) return null;
	const token = store.resolve(env, url);
	if (!token) return null;
	return { url, token: token.token, agent: token.name };
}

/** A hook's stdin, as JSON. Anything else is an empty input, which the hooks ignore. */
async function hookInput(): Promise<HookInput> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	try {
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		return typeof parsed === 'object' && parsed !== null ? (parsed as HookInput) : {};
	} catch {
		return {};
	}
}

/** True when two connections reach the same dashboard with the same token. */
export function sameConnection(a: { url: string; token: string }, b: { url: string; token: string }): boolean {
	return a.url === b.url && a.token === b.token;
}

/**
 * Where `secret get` and `secret put` send this project's token, and which token.
 *
 * `--url` may name another dashboard, but only a token paired with that one goes
 * there: the `AGENT_DASHBOARD_TOKEN` and `agent_token` tokens belong to the
 * dashboard this plugin is set up for, and are never sent anywhere else.
 */
export function secretTarget(
	store: Store,
	env: NodeJS.ProcessEnv,
	flag: string | undefined
): { url: string; token: Resolved } | { refused: string } {
	const configured = [env.AGENT_DASHBOARD_URL?.trim(), readSettings(store)?.url, settingsFrom(env).url].filter(
		(u): u is string => !!u
	);
	const url = flag?.trim() || configured[0];
	const token = url ? store.resolve(env, url) : null;
	if (!url || !token) {
		return { refused: 'This project is not connected to the dashboard yet: pair it first (wildware-feed:connecting-to-the-feed).' };
	}
	if (token.source !== 'paired' && !configured.some((u) => sameOrigin(u, url))) {
		return { refused: `--url names a dashboard this plugin is not set up for, and only a token paired with it may go there: pair this project with it first.` };
	}
	return { url, token };
}

/** The lead's own dashboard and token, for `teammate`: the same rules as `secret` (see [secretTarget]). */
export function leadTarget(store: Store, env: NodeJS.ProcessEnv, flag: string | undefined): Dashboard | { refused: string } {
	const target = secretTarget(store, env, flag);
	if ('refused' in target) return target;
	return { url: target.url, token: target.token.token, agent: target.token.name };
}

type Flags = {
	url?: string;
	about?: string;
	channels?: string;
	'idle-minutes'?: string;
	to?: string;
	'token-file'?: string;
	name?: string;
	timeout?: string;
	brief?: boolean;
	'only-mine'?: boolean;
	for?: string;
};

const TEAMMATE_USAGE =
	'Usage: teammate add <name> [--about <text>] [--channels a,b] [--idle-minutes N] [--to <file>] | teammate list | teammate release <name>';

/** `teammate add|list|release`, run by the lead with its own token. Prints no token. */
export async function teammate(
	sub: string | undefined,
	name: string | undefined,
	flags: Flags,
	env: NodeJS.ProcessEnv,
	lead: Dashboard | { refused: string },
	script?: string
): Promise<number> {
	const say = (text: string) => process.stdout.write(`${text}\n`);
	if (sub !== 'add' && sub !== 'list' && sub !== 'release') {
		say(TEAMMATE_USAGE);
		return 2;
	}
	if ((sub === 'add' || sub === 'release') && !name) {
		say(TEAMMATE_USAGE);
		return 2;
	}
	if ('refused' in lead) {
		say(lead.refused);
		return 2;
	}
	try {
		if (sub === 'add') {
			const idle = flags['idle-minutes'] ? Number(flags['idle-minutes']) : undefined;
			if (idle !== undefined && !Number.isInteger(idle)) {
				say('--idle-minutes takes a whole number of minutes (5 to 1440)');
				return 2;
			}
			const channels = flags.channels?.split(',').map((c) => c.trim()).filter(Boolean);
			say(await addTeammate(lead, { name: name!, about: flags.about, channels, idleMinutes: idle, to: flags.to, script }, env));
		} else if (sub === 'list') {
			const out = await callTool(lead, 'list_teammates', {});
			say(JSON.stringify(out.teammates ?? out, null, 2));
		} else {
			await callTool(lead, 'release_teammate', { name });
			const file = join(matesDir(env), `${name}.json`);
			rmSync(file, { force: true });
			say(`Released "${name}". Its token no longer works.`);
		}
		return 0;
	} catch (e) {
		say(`teammate ${sub}: ${e instanceof Error ? e.message : 'failed'}`);
		return 1;
	}
}

const MATE_USAGE =
	"Usage: mate claim <name> <code|-> --url <dashboard> [--to <file>] | mate call <tool> ['<json args>'] | mate wait [--timeout 25] [--brief] [--only-mine] | mate monitor [--only-mine] [--for 29] | mate release; call, wait, monitor and release take --token-file <file> (or --name <teammate>, or WILDWARE_FEED_TEAMMATE_FILE)";

/** The teammate token file a `mate` command uses. */
export function mateFile(flags: Flags, env: NodeJS.ProcessEnv): string | null {
	const file = flags['token-file']?.trim() || env.WILDWARE_FEED_TEAMMATE_FILE?.trim();
	if (file) return file;
	const name = flags.name?.trim();
	return name ? join(matesDir(env), `${name}.json`) : null;
}

/** `mate call|wait|monitor|release`, run by a helper with its own token. Prints the tool's result. */
export async function mate(
	sub: string | undefined,
	rest: string[],
	flags: Flags,
	env: NodeJS.ProcessEnv,
	script?: string,
	stdin: () => string = () => readFileSync(0, 'utf8')
): Promise<number> {
	const say = (text: string) => process.stdout.write(`${text}\n`);
	if (sub === 'claim') {
		// A lead that called register_teammate itself (a Codex lead over MCP): the code goes straight to a file.
		const url = flags.url?.trim() || env.AGENT_DASHBOARD_URL?.trim() || env.DASHBOARD_URL?.trim();
		if (!rest[0] || !rest[1] || !url) {
			say(MATE_USAGE);
			return 2;
		}
		try {
			// "-" reads the code from stdin, so it stays out of the process list and shell history.
			const code = rest[1] === '-' ? stdin().trim() : rest[1];
			say(await claimToFile(url, code, { name: rest[0], to: flags.to, script }, env));
			return 0;
		} catch (e) {
			say(`mate claim: ${e instanceof Error ? e.message : 'failed'}`);
			return 1;
		}
	}
	const file = mateFile(flags, env);
	if (!file || (sub !== 'call' && sub !== 'wait' && sub !== 'monitor' && sub !== 'release') || (sub === 'call' && !rest[0])) {
		say(MATE_USAGE);
		return 2;
	}
	try {
		if (sub === 'call') {
			say(JSON.stringify(await mateCall(file, rest[0], jsonArgs(rest[1]))));
		} else if (sub === 'wait') {
			const timeout = flags.timeout ? Number(flags.timeout) : 25;
			const args: Record<string, unknown> = { timeout_seconds: Number.isFinite(timeout) ? Math.min(25, Math.max(1, Math.round(timeout))) : 25 };
			if (flags.brief) args.brief = true;
			if (flags['only-mine']) args.only_mine = true;
			say(JSON.stringify(await mateWait(file, args)));
		} else if (sub === 'monitor') {
			const mins = flags.for === undefined ? 29 : Number(flags.for);
			if (!Number.isFinite(mins) || mins <= 0) {
				say('mate monitor: --for takes minutes, e.g. --for 29');
				return 2;
			}
			return await mateMonitor(file, { onlyMine: !!flags['only-mine'], forMinutes: mins });
		} else {
			say(await mateRelease(file));
		}
		return 0;
	} catch (e) {
		say(`mate ${sub}: ${e instanceof Error ? e.message : 'failed'}`);
		return 1;
	}
}

const SKILLS_USAGE = 'Usage: skills sync | skills status | skills push <name or folder> [--note <what changed>] | skills off | skills on';

/** `skills …`: the team's shared skills on this machine. */
export async function skillsCommand(
	sub: string | undefined,
	what: string | undefined,
	note: string | undefined,
	io: {
		env: NodeJS.ProcessEnv;
		cwd: string;
		target: { url: string; token: string } | { problem: string };
		/** Off by something other than the machine's own switch, which `on` can't undo. */
		off: boolean;
		say: (text: string) => void;
		fetch?: typeof globalThis.fetch;
	}
): Promise<number> {
	const { env, say, target } = io;
	const off = io.off || skillsOff(env);
	if (sub === 'hook') {
		// Whatever this prints lands in the model's context, so it prints nothing, ever.
		if (!off && !('problem' in target)) {
			await syncSkills({ baseUrl: target.url, token: target.token, env, fetch: io.fetch, deadline: Date.now() + HOOK_SYNC_MS, lockWaitMs: 1_000 });
		}
		return 0;
	}
	if (sub === 'off' || sub === 'on') {
		try {
			setSkillsOff(env, sub === 'off');
		} catch (e) {
			say(`skills ${sub}: ${e instanceof Error ? e.message : 'failed'}`);
			return 1;
		}
		if (sub === 'off') say('Shared skills are off on this machine. The ones already here stay as they are. Undo with `skills on`.');
		else if (io.off || skillsOff(env)) say("Shared skills are still off: the plugin's `skills` option or AGENT_DASHBOARD_SKILLS says so.");
		else say('Shared skills are on. Open sessions pick them up within ten minutes, or run `skills sync`.');
		return 0;
	}
	if ((sub !== 'sync' && sub !== 'status' && sub !== 'push') || (sub === 'push' && !what)) {
		say(SKILLS_USAGE);
		return 2;
	}
	if (off && sub === 'sync') {
		say('Shared skills are off on this machine, so nothing was synced. Turn them on with `skills on`.');
		return 0;
	}
	if ('problem' in target) {
		say(target.problem);
		return 2;
	}
	const options = { baseUrl: target.url, token: target.token, env, fetch: io.fetch };
	if (sub === 'push') {
		const sent = await pushSkill({ ...options, what: what!, note, cwd: io.cwd });
		say(sent.text);
		return sent.ok ? 0 : 1;
	}
	const report = await syncSkills({ ...options, dryRun: sub === 'status' });
	if (off) say('Shared skills are off on this machine, so nothing here is kept up to date.');
	say(sub === 'status' ? describeStatus(report) : describeSync(report));
	return report.problem ? 1 : 0;
}

/**
 * The dashboard's address as Codex itself is set up with it: the `url` of the `agent-dashboard`
 * server in its config.toml. Codex's hooks get no plugin options, so this is where to find it.
 */
export function codexConfigUrl(env: NodeJS.ProcessEnv): string | undefined {
	let toml: string;
	try {
		toml = readFileSync(join(env.CODEX_HOME?.trim() || join(env.HOME ?? '', '.codex'), 'config.toml'), 'utf8');
	} catch {
		return undefined;
	}
	const section = /^\[mcp_servers\.(?:agent-dashboard|"agent-dashboard")\][ \t]*(?:#.*)?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml);
	const url = section && /^[ \t]*url[ \t]*=[ \t]*(["'])(.+?)\1/m.exec(section[1]);
	return url ? url[2].replace(/[?#].*$/, '') : undefined;
}

/**
 * Whether this script is the copy inside the Codex plugin. It then has no plugin data folder of
 * ours, whatever the environment says, and connects the way the doorbell does.
 */
const isCodexCopy = (script: string | undefined): boolean => !!script && existsSync(join(dirname(dirname(resolve(script))), '.codex-plugin'));

/** What a failed secret command prints: its own words, or a fixed sentence that holds nothing. */
export function secretFailure(e: unknown): string {
	if (e instanceof SecretError) return e.message;
	// A file error names only the path it was given (--to, --from, --env-file).
	const file = e as NodeJS.ErrnoException;
	if (e instanceof Error && typeof file.syscall === 'string' && typeof file.code === 'string') return e.message;
	return 'it failed, and nothing was saved: run it again for a fresh link';
}

/** The env the claim code reads: the data folder and this project's key. */
export function claimEnv(store: Store, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...env, CLAUDE_PLUGIN_DATA: store.data, WILDWARE_FEED_PROJECT_KEY: store.key };
}

function status(store: Store, env: NodeJS.ProcessEnv): string {
	const settings = readSettings(store);
	const paired = store.paired();
	const pending = store.pending();
	const lines = [`Project: ${store.root}`, `Dashboard: ${settings?.url ?? 'not set (dashboard_url under /plugin)'}`];
	if (paired) lines.push(`Paired as "${paired.name}" with ${paired.url} on ${paired.paired_at}.`);
	else lines.push('Not paired.');
	if (pending) lines.push(`A pairing is waiting for the owner: code ${pending.code}. Run \`pair wait\`.`);
	const token = store.resolve(env, settings?.url ?? undefined);
	lines.push(
		token
			? `Token in use: ${token.source === 'env' ? 'AGENT_DASHBOARD_TOKEN' : token.source === 'paired' ? 'this project\'s pairing' : 'the agent_token plugin option'}.`
			: 'No token: the dashboard tools will be refused until this project is paired.'
	);
	return lines.join('\n');
}

/**
 * What the Codex doorbell connects with. There is no plugin data folder outside Claude Code, so
 * it reads what Codex's own config reads: AGENT_DASHBOARD_URL (or --url) and AGENT_DASHBOARD_TOKEN,
 * then the token file the connect guide saves. The same plain-http rule as every other token.
 */
export function doorbellConnection(
	env: NodeJS.ProcessEnv,
	url: string | undefined,
	readTokenFile: (path?: string) => string | null = (path) => {
		try {
			return readFileSync(path ?? join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME ?? '', '.config'), 'wildware-feed', 'token'), 'utf8');
		} catch {
			return null;
		}
	},
	tokenFile?: string
): { url: string; token: string } | { problem: string } {
	const base = (url?.trim() || env.AGENT_DASHBOARD_URL?.trim() || '').replace(/\/+$/, '').replace(/\/mcp$/, '');
	if (!base) return { problem: 'no dashboard address. Pass --url https://your-dashboard or set AGENT_DASHBOARD_URL.' };
	if (!safeTransport(base)) return { problem: 'the dashboard address must be https (or a private network).' };
	// A named token file is the only source: a service must never fall back to another agent's token.
	if (tokenFile) {
		const token = readTokenFile(tokenFile)?.trim();
		return token ? { url: base, token } : { problem: `cannot read a token from ${tokenFile}.` };
	}
	const token = env.AGENT_DASHBOARD_TOKEN?.trim() || readTokenFile()?.trim();
	if (!token) return { problem: 'no token. Set AGENT_DASHBOARD_TOKEN or pair first (see the Codex guide).' };
	return { url: base, token };
}

const MONITOR_WAIT_MS = 5_000;
const SAY_AFTER_MS = 20_000;

/* c8 ignore start -- the process wrapper; what it calls is tested. */
async function monitor(store: Store, env: NodeJS.ProcessEnv): Promise<void> {
	const started = Date.now();
	let saidUnconfigured = false;
	let saidStandby = false;
	const claims = claimEnv(store, env);

	for (;;) {
		const found = connection(store, env);
		if (found?.monitor === 'off') {
			process.stderr.write('agent-dashboard monitor: off by configuration\n');
			return;
		}
		if (found && channelIsLive(claims)) {
			if (!saidStandby) {
				saidStandby = true;
				process.stderr.write('agent-dashboard monitor: the channel is delivering for this session; standing by\n');
			}
			await new Promise((r) => setTimeout(r, CLAIM_EVERY_MS));
			continue;
		}
		if (found) {
			// Read the store again every few seconds and before each line: once this
			// project is unpaired or paired elsewhere, the old dashboard is dropped and
			// the loop goes back to waiting for the current one (`./follow.ts`).
			const live = watch(found, () => connection(store, env), sameConnection, MONITOR_WAIT_MS);
			try {
				await runMonitor({
					baseUrl: found.url,
					token: found.token,
					signal: live.signal,
					skills: { env, off: () => skillsAreOff(store, env) },
					write: (line) => {
						if (live.still()) process.stdout.write(`${line}\n`);
					}
				});
			} finally {
				live.stop();
			}
			process.stderr.write("agent-dashboard monitor: this project's pairing changed; waiting for the current one\n");
			continue;
		}
		if (!saidUnconfigured && Date.now() - started >= SAY_AFTER_MS) {
			saidUnconfigured = true;
			const settings = readSettings(store);
			// Silent when there is no URL at all: the plugin is installed, not set up.
			if (settings?.url) {
				process.stdout.write(
					'agent-dashboard monitor: waiting — this project is not paired yet, so nothing will arrive from the dashboard until it is.\n'
				);
			}
		}
		await new Promise((r) => setTimeout(r, MONITOR_WAIT_MS));
	}
}

/**
 * The data folder Claude Code gives an installed plugin, worked out from where
 * this script sits: an installed copy lives at
 * `<config>/plugins/cache/<marketplace>/<plugin>/<version>/bin/feed.mjs`, and its
 * data at `<config>/plugins/data/<plugin>-<marketplace>`. Null for any other
 * place (a checkout, `--plugin-dir`), where `--data` is still needed.
 */
export function dataDirFor(script: string | undefined): string | null {
	if (!script) return null;
	const bin = dirname(resolve(script));
	const version = dirname(bin);
	const plugin = dirname(version);
	const marketplace = dirname(plugin);
	const cache = dirname(marketplace);
	const plugins = dirname(cache);
	if (basename(bin) !== 'bin' || basename(cache) !== 'cache' || basename(plugins) !== 'plugins') return null;
	const id = `${basename(plugin)}-${basename(marketplace)}`.replace(/[^a-zA-Z0-9_-]/g, '-');
	return join(plugins, 'data', id);
}

export async function run(argv: string[], env: NodeJS.ProcessEnv = process.env, script: string | undefined = process.argv[1]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			data: { type: 'string' },
			project: { type: 'string' },
			url: { type: 'string' },
			name: { type: 'string' },
			force: { type: 'boolean' },
			'new-dashboard': { type: 'string' },
			to: { type: 'string' },
			'env-file': { type: 'string' },
			as: { type: 'string' },
			from: { type: 'string' },
			note: { type: 'string' },
			thread: { type: 'string' },
			cwd: { type: 'string' },
			remote: { type: 'string' },
			'token-file': { type: 'string' },
			about: { type: 'string' },
			channels: { type: 'string' },
			'idle-minutes': { type: 'string' },
			timeout: { type: 'string' },
			brief: { type: 'boolean' },
			'only-mine': { type: 'boolean' },
			for: { type: 'string' }
		}
	});
	const [command, sub] = positionals;
	if (command === 'mate') return mate(sub, positionals.slice(2), values, env, script);
	if (command === 'codex') {
		/* c8 ignore start -- the process wrapper; what it calls is tested. */
		const thread = values.thread?.trim();
		const cwd = values.cwd?.trim() ? realFolder(values.cwd.trim()) : undefined;
		const remote = values.remote?.trim() || undefined;
		if (!thread || (sub && sub !== 'install')) {
			process.stderr.write(
				'Usage: feed.mjs codex [install] --thread <codex session name> [--cwd <folder: ring its newest session>] [--url <dashboard>] [--token-file <file>] [--remote unix://PATH|ws://host:port] [--force]\n'
			);
			return 2;
		}
		// A running service waits for a folder that is not there yet; a new one is most likely mistyped.
		if (values.cwd !== undefined && (!cwd || (sub === 'install' && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()))) {
			process.stderr.write(`agent-dashboard doorbell: --cwd needs a folder that exists${cwd ? `, and ${cwd} does not` : ''}\n`);
			return 2;
		}
		if (remote && !parseEndpoint(remote, env)) {
			process.stderr.write('agent-dashboard doorbell: --remote takes unix://, unix://PATH or ws://host:port\n');
			return 2;
		}
		const found = doorbellConnection(env, values.url, undefined, values['token-file']?.trim() || undefined);
		if ('problem' in found) {
			process.stderr.write(`agent-dashboard doorbell: ${found.problem}\n`);
			return 2;
		}
		if (sub === 'install') {
			const home = env.HOME ?? homedir();
			const configHome = env.XDG_CONFIG_HOME?.trim() || undefined;
			let done;
			try {
				done = installDoorbell(
					{
						thread,
						cwd,
						url: found.url,
						remote,
						node: process.execPath,
						script: resolve(script ?? process.argv[1]),
						path: env.PATH,
						codexHome: env.CODEX_HOME?.trim() || undefined,
						configHome
					},
					{ platform: process.platform, home, configHome: configHome ?? join(home, '.config'), token: found.token, force: values.force === true }
				);
			} catch (error) {
				process.stderr.write(`agent-dashboard doorbell: ${error instanceof Error ? error.message : String(error)}\n`);
				return 2;
			}
			process.stdout.write(
				`Wrote ${done.file}\nSaved this doorbell's token to ${done.tokenFile} (only you can read it).\n` +
					`Start it with:\n${done.next.map((line) => `  ${line}`).join('\n')}\n${done.note}\n`
			);
			return 0;
		}
		process.stderr.write(`agent-dashboard doorbell: ringing ${cwd ? `the newest Codex session in ${cwd}` : `Codex session "${thread}"`} for ${found.url}\n`);
		await runDoorbell({ baseUrl: found.url, token: found.token, thread, cwd, remote, skills: { env, off: () => skillsOff(env) } });
		return 0;
		/* c8 ignore stop */
	}
	const data = values.data?.trim() || env.CLAUDE_PLUGIN_DATA?.trim() || dataDirFor(script);
	const project = values.project?.trim() || env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
	if (command === 'skills') {
		const ours = data && !isCodexCopy(script) ? Store.for(data, project) : null;
		const from = ours && secretTarget(ours, env, values.url);
		const target =
			from === null
				? doorbellConnection(env, values.url || env.AGENT_DASHBOARD_URL || codexConfigUrl(env), undefined, values['token-file']?.trim() || undefined)
				: 'refused' in from
					? { problem: from.refused }
					: { url: from.url, token: from.token.token };
		return skillsCommand(sub, positionals[2], values.note, {
			env,
			cwd: process.cwd(),
			target,
			off: env.AGENT_DASHBOARD_SKILLS?.trim().toLowerCase() === 'off' || (ours !== null && readSettings(ours)?.skills === 'off'),
			say: (text) => process.stdout.write(`${text}\n`)
		});
	}
	if (!data && command === 'teammate') {
		const found = doorbellConnection(env, values.url, undefined, values['token-file']?.trim() || undefined);
		return teammate(sub, positionals[2], values, env, 'problem' in found ? { refused: `no lead token: ${found.problem}` } : { url: found.url, token: found.token, agent: null }, script);
	}
	if (!data) {
		process.stderr.write('wildware-feed: --data <plugin data folder> is required\n');
		return 2;
	}
	const store = Store.for(data, project);
	if (command === 'teammate') return teammate(sub, positionals[2], values, env, leadTarget(store, env, values.url), script);
	const say = (text: string) => {
		if (text) process.stdout.write(`${text}\n`);
	};

	switch (command) {
		case 'headers':
			say(JSON.stringify(headers(store, env)));
			return 0;
		case 'session-start':
			say(await sessionStartWithSkills(store, env));
			return 0;
		case 'monitor':
			await monitor(store, env);
			return 0;
		case 'status':
			say(status(store, env));
			return 0;
		case 'forget':
			say(store.forget() ? 'Forgot this project\'s token. It is no longer paired.' : 'This project was not paired.');
			store.clearPending();
			return 0;
		case 'pair': {
			if (sub === 'start') {
				const url = values.url?.trim() || readSettings(store)?.url || settingsFrom(env).url;
				if (!url || url.includes('${')) {
					say('No dashboard URL. Pass --url https://your-dashboard, or set dashboard_url under /plugin.');
					return 2;
				}
				return startPairing(store, {
					url,
					name: values.name ?? '',
					force: values.force,
					known: [readSettings(store)?.url, settingsFrom(env).url, store.paired()?.url],
					newDashboard: values['new-dashboard']
				});
			}
			if (sub === 'wait') return waitForPairing(store);
			say('Usage: pair start --url <dashboard> --name <agent name> [--new-dashboard <host>] | pair wait');
			return 2;
		}
		case 'prompt': {
			// Any failure here leaves the decision to the terminal: print nothing, exit 0.
			const input = await hookInput();
			const target = promptTarget(store, env);
			if (!target) return 0;
			const log = (line: string) => process.stderr.write(`wildware-feed prompt: ${line}\n`);
			try {
				const out = await permissionPrompt(input, target, {}, { log });
				if (out) say(JSON.stringify(out));
			} catch (e) {
				log(e instanceof Error ? e.message : 'failed');
			}
			return 0;
		}
		case 'refused': {
			const input = await hookInput();
			const target = promptTarget(store, env);
			if (!target) return 0;
			const log = (line: string) => process.stderr.write(`wildware-feed refused: ${line}\n`);
			try {
				await reportRefusals(input, target, store.data, { log });
			} catch (e) {
				log(e instanceof Error ? e.message : 'failed');
			}
			return 0;
		}
		case 'secret': {
			const name = positionals[2];
			const usage =
				'Usage: secret get <NAME> --to <file> | secret get <NAME> --env-file <file> [--as VAR] | secret put <NAME> --from <file> [--note <text>]';
			if (!name || (sub !== 'get' && sub !== 'put')) {
				say(usage);
				return 2;
			}
			const target = secretTarget(store, env, values.url);
			if ('refused' in target) {
				say(target.refused);
				return 2;
			}
			const { url, token } = target;
			try {
				if (sub === 'get') {
					say(await getSecret({ url, token: token.token, name, to: values.to, envFile: values['env-file'], as: values.as, force: values.force }));
				} else {
					if (!values.from) {
						say(usage);
						return 2;
					}
					say(await putSecret({ url, token: token.token, name, from: values.from, note: values.note }));
				}
				return 0;
			} catch (e) {
				// The dashboard's words, never a value, a link or a token.
				say(`secret ${sub} ${name}: ${secretFailure(e)}`);
				return 1;
			}
		}
		default:
			say('Usage: feed.mjs <headers|session-start|monitor|codex|codex install|status|forget|pair start|pair wait|secret get|secret put|prompt|refused|skills|teammate|mate> --data <dir> [--project <dir>]');
			return 2;
	}
}
/* c8 ignore stop */
