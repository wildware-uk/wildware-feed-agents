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

	it.each(['agents/openai.yaml', 'Agents/openai.yaml', 'AGENTS/a/b.md'])('refuses %j, since Codex reads settings from there', (path) => {
		expect(problem([file('SKILL.md', md()), file(path)])).toMatch(/Codex reads settings .* agents\/ folder/);
	});

	it.each(['more/SKILL.md', 'more/skill.MD', 'a/b/Skill.md'])('refuses %j, which Codex would list as a skill of its own', (path) => {
		expect(problem([file('SKILL.md', md()), file(path, md('hooks: x\n'))])).toMatch(/only the one at the top can be called SKILL\.md/);
	});

	it('takes agents and SKILL.md in paths that mean neither', () => {
		expect(problem([file('SKILL.md', md()), file('docs/agents/a.md'), file('agents.md'), file('docs/my-SKILL.md'), file('SKILL.md.txt')])).toBeNull();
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

	it.each([
		['a comment', '# --- old\nlicense: MIT\n', 4],
		['the end of a comment', '# old ---\n', 4],
		['a value', 'license: MIT --- or so\n', 4],
		['a longer line of dashes', '#-----\n', 4],
		['an indented line', 'metadata:\n  ---\n  owner: ops\n', 5],
		['block text', 'metadata: |\n  one\n  two --- three\n', 6]
	])('refuses --- in %s, where Claude Code would end the frontmatter', (_, extra, line) => {
		expect(problem([file('SKILL.md', md(extra))])).toMatch(new RegExp(`line ${line} has ---`));
	});

	it('refuses --- in a description, and leaves it alone in the text below', () => {
		expect(problem([file('SKILL.md', md())], 'Use when a --- b')).toMatch(/description.*---/);
		expect(problem([file('SKILL.md', md().replace('Use when', 'Use --- when'))])).toMatch(/---/);
		expect(problem([file('SKILL.md', md('', 'One\n\n---\n\nTwo --- three\n'))])).toBeNull();
	});

	it.each(['\u00a0', '\u3000', '\ufeff', '\v', '\f', 'x', '-'])('does not take a marker line with %j after it', (after) => {
		expect(problem([file('SKILL.md', md().replace('\n---\n', `\n---${after}\n`))])).toMatch(/---|control character/);
		expect(problem([file('SKILL.md', md().replace('---\n', `---${after}\n`))])).toMatch(/---/);
		// Nor when a proper one follows: the two would end in different places.
		expect(problem([file('SKILL.md', md(`---${after}\n`))])).toMatch(/---|control character/);
	});

	it('takes spaces, tabs and a carriage return after a marker line', () => {
		expect(problem([file('SKILL.md', md().replaceAll('---\n', '--- \t\r\n'))])).toBeNull();
	});

	describe.each([' ', ' ', '　', '﻿'])('with the blank %j, which YAML does not count as one', (odd) => {
		it.each([
			['after the name', md().replace('name: deploy-notes', `name: deploy-notes${odd}`), 2],
			['after the name and a space, before a carriage return', md().replace('name: deploy-notes', `name: deploy-notes${odd} \r`), 2],
			['after the name, before a comment', md().replace('name: deploy-notes', `name: deploy-notes${odd} # x`), 2],
			['after a quoted name', md().replace('name: deploy-notes', `name: "deploy-notes"${odd}`), 2],
			['between a quoted name and a comment', md().replace('name: deploy-notes', `name: "deploy-notes"${odd}# x`), 2],
			['before the name', md().replace('name: ', `name: ${odd}`), 2],
			['in place of the space after a field', md().replace('name: ', `name:${odd}`), 2],
			['at the end of a description', md().replace('notes.\n', `notes.${odd}\n`), 3],
			['just inside the quotes', md().replace('description: Use when writing deploy notes.', `description: "Use it.${odd}"`), 3],
			['alone on a line', md(`${odd}\n`), 4],
			['alone on an indented line', md(`metadata:\n  ${odd}\n  owner: ops\n`), 5],
			['at the start of a line', md(`${odd}license: MIT\n`), 4],
			['at the end of a value under metadata', md(`metadata:\n  owner: ops${odd}\n`), 5],
			['at the start of block text', md(`license: |\n\n  ${odd}one\n  two\n`), 6],
			['at the end of block text', md(`license: |\n  one\n  two${odd}\n\n# note\n`), 6],
			['alone on a line of block text', md(`license: |\n  one\n  ${odd}\n  two\n`), 6]
		])('refuses one %s', (_, content, line) => {
			expect(problem([file('SKILL.md', content)])).toMatch(new RegExp(`line ${line} has a blank .* space or tab`));
		});

		it('takes one in the middle of a description or in a comment', () => {
			const described = (value: string) => md().replace('Use when writing deploy notes.', value);
			for (const value of [`Use${odd}when`, `"Say \\"${odd}hi\\" to it"`, `'It''${odd}s'`, `"Use${odd} # when"`, `|\n  Use "it"${odd}# when\n  note:${odd}x`, `|\n  Use${odd}\n\n  ${odd}it${odd}\n  now`]) {
				expect(problem([file('SKILL.md', described(value))]), value).toBeNull();
			}
			expect(problem([file('SKILL.md', md(`# note${odd}\n`))])).toBeNull();
		});

		it('does not take one before a # for the start of a comment', () => {
			expect(problem([file('SKILL.md', md('', '', `deploy-notes${odd}# x`))])).toMatch(/calls it/);
		});
	});

	it('takes spaces, tabs and a carriage return at the ends of a value and alone on a line', () => {
		expect(problem([file('SKILL.md', md(' \t\r\nlicense: \t MIT \t\r\n\r\nmetadata:\n  owner: ops \t\r\n', '', 'deploy-notes \t\r'))])).toBeNull();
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
