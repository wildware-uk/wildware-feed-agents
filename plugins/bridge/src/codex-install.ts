/**
 * `feed.mjs codex install`: keep the Codex doorbell running in the background.
 *
 * Linux gets a systemd user service, macOS a launchd agent. Both restart the doorbell if it
 * stops. Neither file holds the token: the doorbell reads `~/.config/wildware-feed/token`, and
 * install writes it there (owner-only) when it only came from AGENT_DASHBOARD_TOKEN.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type DoorbellService = {
	/** The Codex session name (or id). */
	thread: string;
	/** The dashboard address. */
	url: string;
	/** The shared app-server address, when not the default. */
	remote?: string;
	/** The Node program and this script, both absolute. */
	node: string;
	script: string;
	/** PATH for the service, so it finds `codex`. */
	path?: string;
	/** CODEX_HOME, when set. */
	codexHome?: string;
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

function args(service: DoorbellService): string[] {
	const list = [service.node, service.script, 'codex', '--thread', service.thread, '--url', service.url];
	if (service.remote) list.push('--remote', service.remote);
	return list;
}

/** One argument for a systemd ExecStart line: quoted, with `$` and `%` left literal. */
function systemdQuote(value: string): string {
	const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$').replace(/%/g, '%%');
	return `"${escaped}"`;
}

/** A systemd environment assignment, quoted the same way. */
function systemdEnv(name: string, value: string): string {
	return `Environment=${systemdQuote(`${name}=${value}`)}`;
}

/** The systemd user unit. */
export function systemdUnit(service: DoorbellService): string {
	const lines = [
		'[Unit]',
		`Description=Wildware Feed doorbell for the Codex session ${service.thread.replace(/[\r\n%]/g, ' ')}`,
		'After=network-online.target',
		'Wants=network-online.target',
		'',
		'[Service]',
		`ExecStart=${args(service).map(systemdQuote).join(' ')}`,
		'Restart=always',
		'RestartSec=5'
	];
	if (service.path) lines.push(systemdEnv('PATH', service.path));
	if (service.codexHome) lines.push(systemdEnv('CODEX_HOME', service.codexHome));
	lines.push('', '[Install]', 'WantedBy=default.target', '');
	return lines.join('\n');
}

function xml(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The launchd agent for macOS. */
export function launchdPlist(service: DoorbellService, logFile: string): string {
	const env: string[] = [];
	if (service.path) env.push(`\t\t<key>PATH</key>\n\t\t<string>${xml(service.path)}</string>`);
	if (service.codexHome) env.push(`\t\t<key>CODEX_HOME</key>\n\t\t<string>${xml(service.codexHome)}</string>`);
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
		'\t<true/>',
		'\t<key>StandardErrorPath</key>',
		`\t<string>${xml(logFile)}</string>`,
		'</dict>',
		'</plist>',
		''
	].join('\n');
}

export type InstallResult = { file: string; next: string[]; savedToken: string | null };

/**
 * Write the service file (and the token file, when the token only lives in the environment).
 * Returns what was written and the commands that start it. Starts nothing itself.
 */
export function installDoorbell(
	service: DoorbellService,
	options: { platform: NodeJS.Platform; home: string; configHome: string; envToken?: string }
): InstallResult {
	let savedToken: string | null = null;
	const tokenFile = join(options.configHome, 'wildware-feed', 'token');
	if (options.envToken?.trim() && !existsSync(tokenFile)) {
		mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
		writeFileSync(tokenFile, `${options.envToken.trim()}\n`, { mode: 0o600 });
		chmodSync(tokenFile, 0o600);
		savedToken = tokenFile;
	}
	const name = serviceName(service.thread);
	if (options.platform === 'darwin') {
		const file = join(options.home, 'Library', 'LaunchAgents', `dev.wildware.${name}.plist`);
		const log = join(options.home, 'Library', 'Logs', `${name}.log`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, launchdPlist(service, log));
		return {
			file,
			savedToken,
			next: [`launchctl bootout gui/$(id -u) "${file}" 2>/dev/null; launchctl bootstrap gui/$(id -u) "${file}"`, `tail -f "${log}"`]
		};
	}
	const file = join(options.configHome, 'systemd', 'user', `${name}.service`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, systemdUnit(service));
	return {
		file,
		savedToken,
		next: [
			'systemctl --user daemon-reload',
			`systemctl --user enable ${name}`,
			`systemctl --user restart ${name}`,
			`journalctl --user -u ${name} -f`
		]
	};
}
