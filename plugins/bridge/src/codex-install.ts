/**
 * `feed.mjs codex install`: write the files that keep the Codex doorbell running in the
 * background. Linux gets a systemd user service, macOS a launchd agent; both restart the doorbell
 * if it stops.
 *
 * Install only writes files and prints the commands that start them. It never enables anything
 * at boot or login: when services come up is the operator's call.
 *
 * Each service gets its own token file (`~/.config/wildware-feed/<service>.token`, owner-only),
 * so two doorbells for two agents never share a token, and running install again replaces a
 * rotated one. The service file itself holds no token.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type DoorbellService = {
	/** The Codex session name (or id). */
	thread: string;
	/** Ring the newest session in this folder; `thread` then only names the service. */
	cwd?: string;
	/** The dashboard address. */
	url: string;
	/** The shared app-server address, when not the default. */
	remote?: string;
	/** The Node program and this script, both absolute. */
	node: string;
	script: string;
	/** This service's own token file. */
	tokenFile: string;
	/** PATH for the service, so it finds `codex`. */
	path?: string;
	/** CODEX_HOME, when set. */
	codexHome?: string;
	/** XDG_CONFIG_HOME, when set. */
	configHome?: string;
};

/** A name safe for a file and a service, from the session name. */
export function serviceName(thread: string): string {
	const slug = thread
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40);
	return `wildware-feed-doorbell${slug ? `-${slug}` : ''}`;
}

/** Control characters (newlines included) would break a service file line, so they are refused. */
const CONTROL = /[\u0000-\u001f\u007f]/;

function checkValues(service: DoorbellService) {
	const fields: [string, string | undefined][] = [
		['--thread', service.thread],
		['--cwd', service.cwd],
		['--url', service.url],
		['--remote', service.remote],
		['the Node path', service.node],
		['the script path', service.script],
		['the token file path', service.tokenFile],
		['PATH', service.path],
		['CODEX_HOME', service.codexHome],
		['XDG_CONFIG_HOME', service.configHome]
	];
	for (const [name, value] of fields) {
		if (value !== undefined && CONTROL.test(value)) throw new Error(`${name} contains a control character (such as a newline)`);
	}
}

function args(service: DoorbellService): string[] {
	const list = [service.node, service.script, 'codex', '--thread', service.thread, '--url', service.url, '--token-file', service.tokenFile];
	if (service.cwd) list.push('--cwd', service.cwd);
	if (service.remote) list.push('--remote', service.remote);
	return list;
}

function environment(service: DoorbellService): [string, string][] {
	const env: [string, string][] = [];
	if (service.path) env.push(['PATH', service.path]);
	if (service.codexHome) env.push(['CODEX_HOME', service.codexHome]);
	if (service.configHome) env.push(['XDG_CONFIG_HOME', service.configHome]);
	return env;
}

/** One argument for a systemd ExecStart line: quoted, with `$` and `%` left literal. */
function systemdQuote(value: string): string {
	const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$').replace(/%/g, '%%');
	return `"${escaped}"`;
}

/** The systemd user unit. */
export function systemdUnit(service: DoorbellService): string {
	checkValues(service);
	return [
		'[Unit]',
		`Description=Wildware Feed doorbell for the Codex session ${service.thread.replace(/%/g, '%%')}`,
		'After=network-online.target',
		'Wants=network-online.target',
		'',
		'[Service]',
		`ExecStart=${args(service).map(systemdQuote).join(' ')}`,
		'Restart=always',
		'RestartSec=5',
		// Exit 2 is a usage or setup problem (no token, bad flag): restarting cannot fix it.
		'RestartPreventExitStatus=2',
		...environment(service).map(([name, value]) => `Environment=${systemdQuote(`${name}=${value}`)}`),
		'',
		'[Install]',
		'WantedBy=default.target',
		''
	].join('\n');
}

function xml(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The launchd agent for macOS. */
export function launchdPlist(service: DoorbellService, logFile: string): string {
	checkValues(service);
	const env = environment(service).map(([name, value]) => `\t\t<key>${name}</key>\n\t\t<string>${xml(value)}</string>`);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		'<dict>',
		'\t<key>Label</key>',
		`\t<string>dev.wildware.${serviceName(service.thread)}</string>`,
		'\t<key>ProgramArguments</key>',
		'\t<array>',
		...args(service).map((arg) => `\t\t<string>${xml(arg)}</string>`),
		'\t</array>',
		...(env.length ? ['\t<key>EnvironmentVariables</key>', '\t<dict>', ...env, '\t</dict>'] : []),
		'\t<key>RunAtLoad</key>',
		'\t<true/>',
		'\t<key>KeepAlive</key>',
		'\t<dict>',
		'\t\t<key>SuccessfulExit</key>',
		'\t\t<false/>',
		'\t</dict>',
		'\t<key>StandardErrorPath</key>',
		`\t<string>${xml(logFile)}</string>`,
		'</dict>',
		'</plist>',
		''
	].join('\n');
}

/** Where a service's own token file lives. */
export function tokenFileFor(configHome: string, thread: string): string {
	return join(configHome, 'wildware-feed', `${serviceName(thread)}.token`);
}

export type InstallResult = { file: string; tokenFile: string; next: string[]; note: string };

/** Write a file, unless a different one is already there and `force` was not given. */
function writeOnce(file: string, content: string, force: boolean) {
	if (!force && existsSync(file) && readFileSync(file, 'utf8') !== content) {
		throw new Error(`${file} already exists with different settings (another session may map to the same name). Pass --force to replace it.`);
	}
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

/**
 * Write the service file and the service's token file. Returns what was written and the commands
 * that start it. Starts nothing, and enables nothing at boot.
 */
export function installDoorbell(
	service: Omit<DoorbellService, 'tokenFile'>,
	options: { platform: NodeJS.Platform; home: string; configHome: string; token: string; force?: boolean }
): InstallResult {
	const tokenFile = tokenFileFor(options.configHome, service.thread);
	const full: DoorbellService = { ...service, tokenFile };
	const name = serviceName(service.thread);
	const mac = options.platform === 'darwin';
	const log = join(options.home, 'Library', 'Logs', `${name}.log`);
	// Kept out of ~/Library/LaunchAgents on purpose: a plist there would start at every login.
	const file = mac
		? join(options.configHome, 'wildware-feed', `dev.wildware.${name}.plist`)
		: join(options.configHome, 'systemd', 'user', `${name}.service`);
	const content = mac ? launchdPlist(full, log) : systemdUnit(full);

	const token = options.token.trim();
	if (!token || CONTROL.test(token)) throw new Error('the token is empty or contains a control character');
	writeOnce(file, content, options.force ?? false);
	mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
	writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
	chmodSync(tokenFile, 0o600);

	if (mac) {
		return {
			file,
			tokenFile,
			next: [`launchctl bootout gui/$(id -u) "${file}" 2>/dev/null; launchctl bootstrap gui/$(id -u) "${file}"`, `tail -f "${log}"`],
			note: 'Nothing starts it at login; that is up to you (copying the file into ~/Library/LaunchAgents would).'
		};
	}
	return {
		file,
		tokenFile,
		next: ['systemctl --user daemon-reload', `systemctl --user start ${name}`, `journalctl --user -u ${name} -f`],
		note: 'Nothing starts it at boot; that is up to you. If it was already running, restart it instead of start.'
	};
}
