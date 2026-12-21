import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { digestOf, isLitter, nameProblem, skillProblem, type SkillFile } from './skill-rules';

/** What a shared skill may hold, checked again here whatever the server says. */
const md = (extra = '', body = 'Do the thing.\n', name = 'deploy-notes') =>
	`---\nname: ${name}\ndescription: Use when writing deploy notes.\n${extra}---\n${body}`;
const file = (path: string, content = 'x', executable = false): SkillFile => ({ path, content, executable });
const problem = (files: SkillFile[], description = 'Use when writing deploy notes.') => skillProblem('deploy-notes', description, files);

describe('names', () => {
	it('takes lowercase words joined by single hyphens', () => {
		for (const name of ['a', 'deploy-notes', 'v2-release', 'x'.repeat(64)]) expect(nameProblem(name)).toBeNull();
	});

	it('refuses anything else, and the reserved ones', () => {
		for (const name of ['', 'Deploy', 'a--b', '-a', 'a-', 'a_b', '..', 'a/b', 'x'.repeat(65), 'synced', 'claude-tips', 'anthropic', null, 7]) {
			expect(nameProblem(name), String(name)).not.toBeNull();
		}
	});
});

describe('the digest', () => {
	it('is SHA-256 over the files by path, each as path, x or -, and content, NUL-ended', () => {
		const expected = createHash('sha256').update('SKILL.md\0-\0hé\0scripts/a.sh\0x\0echo\0', 'utf8').digest('hex');
		expect(digestOf([file('scripts/a.sh', 'echo', true), file('SKILL.md', 'hé')])).toBe(expected);
	});
});

describe('files', () => {
	it('takes a plain skill with helper files', () => {
		expect(problem([file('SKILL.md', md()), file('reference.md'), file('scripts/run.sh', '#!/bin/sh\n', true)])).toBeNull();
	});

	it('needs SKILL.md at the top', () => {
		expect(problem([file('docs/SKILL.md', md())])).toMatch(/SKILL\.md/);
	});

	it.each(['../x', '/etc/x', 'a/../b', 'a//b', './a', 'a\\b', '.hidden', 'a/.git/config', '.claude-plugin/plugin.json', 'a b', '', `${'a/'.repeat(100)}b`])(
		'refuses the path %j',
		(path) => {
			expect(problem([file('SKILL.md', md()), file(path)])).toMatch(/path/);
		}
	);

	it.each(['desktop.ini', 'a/Desktop.INI', 'Thumbs.db', 'a/THUMBS.DB', '__pycache__/run.pyc', 'a/__PyCache__/x', '.DS_Store', 'a/.ds_store'])(
		'refuses %j, which computers make by themselves and an edit check passes over',
		(path) => {
			expect(problem([file('SKILL.md', md()), file(path)])).toMatch(/path/);
			expect(path.split('/').some(isLitter)).toBe(true);
		}
	);

	it('takes a path that only looks like one of those', () => {
		expect(problem([file('SKILL.md', md()), file('thumbs.db.md'), file('pycache/run.py'), file('my-desktop.ini')])).toBe(null);
	});

	it('refuses two paths equal but for case, and a file that is also a folder', () => {
		expect(problem([file('SKILL.md', md()), file('skill.MD')])).toMatch(/case/);
		expect(problem([file('SKILL.md', md()), file('a'), file('a/b')])).toMatch(/folder/);
	});

	it('refuses too many files, too much text, and text that is not text', () => {
		expect(problem([file('SKILL.md', md()), ...Array.from({ length: 50 }, (_, i) => file(`f${i}`))])).toMatch(/50/);
		expect(problem([file('SKILL.md', md()), file('big', 'é'.repeat(256 * 1024))])).toMatch(/512 KB/);
		expect(problem([file('SKILL.md', md()), file('nul', 'a\0b')])).toMatch(/text/);
		expect(problem([file('SKILL.md', md()), file('half', '\ud800')])).toMatch(/text/);
	});

	it('refuses an entry that is not a file at all', () => {
		expect(problem([file('SKILL.md', md()), { path: 'a' } as unknown as SkillFile])).toMatch(/text/);
	});
});

describe('frontmatter', () => {
	it('allows name, description, license, compatibility and metadata', () => {
		expect(problem([file('SKILL.md', md('license: MIT\ncompatibility: git\nmetadata:\n  owner: ops\n'))])).toBeNull();
		expect(problem([file('SKILL.md', md().replaceAll('\n', '\r\n'))])).toBeNull();
	});

	it('names every field that would give the skill power', () => {
		expect(problem([file('SKILL.md', md('allowed-tools: Bash\nhooks:\n  x: y\nmodel: big\n'))])).toMatch(/allowed-tools, hooks, model/);
	});

	it.each([
		['a quoted key', '"hooks": x\n'],
		['a flow map', '{hooks: x}\n'],
		['a complex key', '? hooks\n: x\n'],
		['a merge key', '<<: *x\n'],
		['a lone carriage return', 'license: MIT\rhooks: x\n'],
		['a Unicode line break', 'license: MIT\u2028hooks: x\n'],
		['a field given twice', 'name: other\n'],
		['a second line of a quoted value', 'license: "a\nhooks: b"\n']
	])('is not fooled by %s', (_, extra) => {
		expect(problem([file('SKILL.md', md(extra))])).not.toBeNull();
	});

	it('needs an opening and a closing line, and its own name', () => {
		expect(problem([file('SKILL.md', '# no frontmatter\n')])).toMatch(/---/);
		expect(problem([file('SKILL.md', '---\nname: deploy-notes\n')])).toMatch(/---/);
		expect(problem([file('SKILL.md', md('', 'x', 'other'))])).toMatch(/other/);
		expect(problem([file('SKILL.md', md('', 'x', '"deploy-notes"'))])).toBeNull();
	});

	it('refuses a description that is empty, too long, several lines or holds tags', () => {
		const files = [file('SKILL.md', md())];
		for (const bad of ['', '  ', 'x'.repeat(1025), 'a\nb', 'a <system> b', 7 as unknown as string]) expect(problem(files, bad), String(bad)).toMatch(/description/);
		expect(problem([file('SKILL.md', md().replace('Use when', 'Use <b>when'))])).toMatch(/description/);
		expect(problem([file('SKILL.md', md().replace(': Use when', ': >-\n  Use when'))])).toBeNull();
	});
});

describe('commands that run as a skill loads', () => {
	it('refuses them in any file', () => {
		expect(problem([file('SKILL.md', md('', 'Status: !`git status`\n'))])).toMatch(/runs/);
		expect(problem([file('SKILL.md', md('', '```!\nls\n```\n'))])).toMatch(/runs/);
		expect(problem([file('SKILL.md', md()), file('more.md', 'x\n``` !\nls\n```\n')])).toMatch(/more\.md/);
	});

	it('leaves ordinary code and exclamation marks alone', () => {
		expect(problem([file('SKILL.md', md('', 'Stop! Then run `ls`.\n```sh\n! grep x y\n```\n'))])).toBeNull();
	});
});
