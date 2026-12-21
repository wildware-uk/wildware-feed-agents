/**
 * What a shared skill may hold, checked here again before anything is written to disk.
 *
 * The server checks every save by the same rules. This copy is for the day it does not: an
 * older or broken server, or somebody else's. A shared skill is a teammate's advice, so it
 * must never be able to give itself tools, hooks or a command that runs as it loads.
 */
import { createHash } from 'node:crypto';

export type SkillFile = { path: string; content: string; executable: boolean };

export const SKILL_MD = 'SKILL.md';
export const MAX_FILES = 50;
export const MAX_BYTES = 512 * 1024;
export const MAX_SKILLS = 200;

const FIELDS = ['name', 'description', 'license', 'compatibility', 'metadata'];

/** Claude's run-on-load forms: `!` right before a backtick command, and a fence opened with `!`. */
const RUN_INLINE = /(?<!`)!`[^`]+`/;
const RUN_FENCE = /(```|~~~)[ \t]*!/;

/** Characters some YAML reader takes for a line break or that have no place in a one-line value. */
const CONTROLS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;

/** A blank other than a space or tab, such as a no-break space, at an end. YAML takes it for text. */
const ODD_START = /^[ \t]*[^\S \t]/;
const ODD_FINISH = /[^\S \t][ \t]*$/;
const hasOddEnd = (text: string) => ODD_START.test(text) || ODD_FINISH.test(text);
const QUOTED = /^[ \t]*(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(.*)$/;

/** Whether a one-line value has such a blank at an end: its own, just inside its quotes, or right after them. */
function valueHasOddEnd(value: string): boolean {
	const quoted = QUOTED.exec(value);
	const outside = (quoted ? quoted[3] : value).replace(/[ \t]#.*$/, '');
	return hasOddEnd(outside) || (quoted !== null && hasOddEnd(quoted[1] ?? quoted[2]));
}

/** Why [name] can't be a shared skill's name, or null when it can. */
export function nameProblem(name: unknown): string | null {
	if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
		return 'a name is lowercase letters and digits, words joined by single hyphens, at most 64 characters (like deploy-notes)';
	}
	if (name === 'synced' || name.startsWith('anthropic') || name.startsWith('claude')) {
		return 'a name can\'t be "synced" or start with "anthropic" or "claude"';
	}
	return null;
}

/**
 * Files a computer makes by itself, when a folder is opened or a script in it is run. They never
 * count as somebody's work, so a skill can't hold one either: it would seem changed ever after.
 */
const LITTER = ['.ds_store', 'thumbs.db', 'desktop.ini', '__pycache__'];
export const isLitter = (name: string) => LITTER.includes(name.toLowerCase());

function pathProblem(path: unknown): string | null {
	const litter = typeof path === 'string' && path.split('/').find((part) => isLitter(part) && !part.startsWith('.'));
	if (litter) return `the path ${JSON.stringify(path.slice(0, 200))} is not allowed: computers make ${litter} by themselves, so it can't be part of a skill`;
	const fine =
		typeof path === 'string' &&
		path.length <= 200 &&
		path.split('/').every((part) => /^[A-Za-z0-9._-]+$/.test(part) && !part.startsWith('.'));
	if (fine && /^agents\//i.test(path)) return `the path "${path}" is not allowed: Codex reads settings for a skill from its agents/ folder`;
	if (fine && /\/skill\.md$/i.test(path)) return `the path "${path}" is not allowed: Codex would list it as a skill of its own, so only the one at the top can be called ${SKILL_MD}`;
	return fine
		? null
		: `the path ${JSON.stringify(String(path).slice(0, 200))} is not allowed: only A-Z a-z 0-9 . _ - between slashes, and nothing starting with a dot`;
}

/**
 * SKILL.md's frontmatter, read just far enough to know every field it sets.
 *
 * Each field starts at the left edge. A line there that isn't a plain `field: value` is refused
 * rather than guessed at, so no fuller YAML reader can find a field in it that we missed.
 *
 * Claude Code ends the frontmatter at the first `---` it meets, even in the middle of a line, so
 * there may be none before the closing line: the two readers would see different fields.
 */
export function readFrontmatter(content: string): { problem: string } | { values: Map<string, string>; refused: string[] } {
	const lines = content.split('\n');
	const isEdge = (line: string) => /^---[ \t\r]*$/.test(line);
	const close = lines.findIndex((line, i) => i > 0 && isEdge(line));
	if (!isEdge(lines[0]) || close < 0) {
		return { problem: `${SKILL_MD} must start with a --- line, then name and description, then another --- line` };
	}
	const values = new Map<string, string>();
	let field = '';
	for (let i = 1; i < close; i++) {
		const line = lines[i].replace(/\r$/, '');
		const at = `${SKILL_MD} line ${i + 1}`;
		if (CONTROLS.test(line)) return { problem: `${at} has a control character in it` };
		if (line.includes('---')) return { problem: `${at} has --- in it, which would end the frontmatter there: only its first and last lines can have that` };
		if (line.startsWith('#')) continue;
		// Indented lines are one text, with ends only at its first and last, except under metadata, which has fields of its own.
		const isText = /^[ \t]/.test(line) && field !== 'metadata';
		const isFirst = () => !values.get(field)?.includes('\n');
		const isLast = () => {
			let next = i + 1;
			while (/^[ \t\r]*$/.test(lines[next])) next++;
			return !/^[ \t]/.test(lines[next]);
		};
		const odd = isText
			? hasOddEnd(line) && (!line.trim() || (ODD_START.test(line) && isFirst()) || (ODD_FINISH.test(line) && isLast()))
			: valueHasOddEnd(line.replace(/^[ \t]*[A-Za-z0-9_.-]+:/, ''));
		if (odd) {
			return { problem: `${at} has a blank at one end that is not a space or tab (a no-break space, say): take it out` };
		}
		if (!line.trim()) continue;
		if (/^\s/.test(line)) {
			if (!field) return { problem: `${at} is indented but belongs to no field` };
			values.set(field, `${values.get(field)}\n${line.trim()}`);
			continue;
		}
		const match = /^([A-Za-z0-9_.-]+):(?:[ \t]+(.*))?$/.exec(line);
		if (!match) return { problem: `${at} is not a plain "field: value"` };
		field = match[1];
		if (values.has(field)) return { problem: `${at} sets ${field} a second time` };
		values.set(field, (match[2] ?? '').trim());
	}
	return { values, refused: [...values.keys()].filter((key) => !FIELDS.includes(key)) };
}

/** A one-line value without its quotes or a comment after it. */
export function plainValue(raw: string | undefined): string {
	const quoted = /^(["'])(.*?)\1/.exec(raw ?? '');
	return quoted ? quoted[2] : (raw ?? '').replace(/[ \t]#.*$/, '').trim();
}

/** What a skill says when its frontmatter asks for more than it may have. */
export const refusedFields = (fields: string[]) =>
	`${SKILL_MD} sets ${fields.join(', ')}, which a shared skill can't: only ${FIELDS.join(', ')}`;

/** Why this skill can't be shared or written here, or null when it can. */
export function skillProblem(name: unknown, description: unknown, files: SkillFile[]): string | null {
	const badName = nameProblem(name);
	if (badName) return badName;
	if (typeof description !== 'string' || !description.trim() || description.length > 1024 || CONTROLS.test(description) || /[\t<>]/.test(description)) {
		return 'the description must be one line of 1 to 1024 characters, without < or >';
	}
	if (description.includes('---')) return "the description can't have --- in it, since that would end the frontmatter there";
	if (files.length > MAX_FILES) return `it has more than ${MAX_FILES} files`;

	const seen = new Set<string>();
	let bytes = 0;
	for (const { path, content } of files) {
		const badPath = pathProblem(path);
		if (badPath) return badPath;
		if (seen.has(path.toLowerCase())) return `the path "${path}" is there twice when case is ignored`;
		seen.add(path.toLowerCase());
		// A half of a character pair can't be written as UTF-8, so it would come back changed.
		if (typeof content !== 'string' || content.includes('\0') || /\p{Surrogate}/u.test(content)) return `${path} is not plain text`;
		bytes += Buffer.byteLength(content);
		if (RUN_INLINE.test(content) || RUN_FENCE.test(content)) {
			return `${path} has a command that runs as the skill loads (an exclamation mark before a backtick, or a \`\`\`! block)`;
		}
	}
	if (bytes > MAX_BYTES) return 'it holds more than 512 KB of text';
	for (const path of seen) {
		for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) {
			if (seen.has(path.slice(0, slash))) return `"${path.slice(0, slash)}" is both a file and a folder`;
		}
	}

	const skill = files.find((f) => f.path === SKILL_MD);
	if (!skill) return `it has no ${SKILL_MD} at the top`;
	const front = readFrontmatter(skill.content);
	if ('problem' in front) return front.problem;
	if (front.refused.length) return refusedFields(front.refused);
	const named = plainValue(front.values.get('name'));
	if (named !== name) return `${SKILL_MD} calls it "${named.slice(0, 80)}", not "${name}"`;
	const described = (front.values.get('description') ?? '').replace(/^[|>][+-]?(?=\n|$)/, '');
	if (!described.trim() || described.length > 4096 || /[<>]/.test(described)) return `the description in ${SKILL_MD} is missing, too long, or has < or > in it`;
	return null;
}

/**
 * Lowercase hex SHA-256 of the files sorted by path, each as `path \0 (x|-) \0 content \0`.
 * The server works out the same. Paths are plain ASCII, so string order is byte order.
 */
export function digestOf(files: SkillFile[]): string {
	const sha = createHash('sha256');
	for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
		sha.update(`${file.path}\0${file.executable ? 'x' : '-'}\0${file.content}\0`, 'utf8');
	}
	return sha.digest('hex');
}
