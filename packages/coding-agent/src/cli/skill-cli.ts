/**
 * `omp skill <action>` handlers: dispatch install/update/uninstall/search/info
 * to the Skillshare installer and list the skills a session resolves.
 */
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";
import type { SkillSearchSort } from "@oh-my-pi/pi-wire/skillshare";
import { installSkills, searchSkills, showSkillInfo, uninstallSkills, updateSkills } from "../skillshare/installer";
import { handleSkillList } from "./skill-list";

/** A parsed `omp skill` invocation minus the action that selects its handler. */
interface SkillInvocation {
	args: string[];
	cwd: string;
	flags: {
		global?: boolean;
		yes?: boolean;
		json?: boolean;
		sort?: SkillSearchSort;
	};
}

export interface SkillCommandArgs extends SkillInvocation {
	action: SkillAction;
}

export const SKILL_USAGE = `Usage: omp skill <action> [...]

  install [@scope/name[@range]...] [-g] [--yes]   Install skills (no specs: install from skills.json)
  update [name...] [-g] [--yes]                   Update installed skills within their ranges
  uninstall <name...> [-g]                        Remove installed skills
  search <query> [--sort relevance|downloads|recent] [--json]
  info <@scope/name[@version]> [--json]
  list [dir] [--json]                             Skills a session in dir resolves, with warnings
`;

function requireArg(value: string | undefined, usage: string): string {
	if (!value) throw new CliUsageError(usage);
	return value;
}

const HANDLERS = {
	install: ({ args, flags, cwd }) =>
		installSkills({ specs: args, global: flags.global === true, yes: flags.yes === true, cwd }),
	update: ({ args, flags, cwd }) =>
		updateSkills({ names: args, global: flags.global === true, yes: flags.yes === true, cwd }),
	uninstall: async ({ args, flags, cwd }) => {
		if (args.length === 0) throw new CliUsageError("usage: omp skill uninstall <name...> [-g]");
		return uninstallSkills({ names: args, global: flags.global === true, cwd });
	},
	search: async ({ args, flags }) =>
		searchSkills({
			query: requireArg(args.join(" ").trim(), "usage: omp skill search <query>"),
			sort: flags.sort ?? "relevance",
			json: flags.json === true,
		}),
	info: async ({ args, flags }) =>
		showSkillInfo({
			spec: requireArg(args[0], "usage: omp skill info <@scope/name[@version]>"),
			json: flags.json === true,
		}),
	list: ({ args, cwd, flags }) => handleSkillList(args, cwd, flags.json === true),
} satisfies Record<string, (cmd: SkillInvocation) => Promise<number>>;

export type SkillAction = keyof typeof HANDLERS;
export const SKILL_ACTIONS = Object.keys(HANDLERS) as SkillAction[];

/**
 * Run one `omp skill` action and return the process exit code. Usage mistakes
 * propagate as {@link CliUsageError}; registry and validation failures are
 * printed as `skill <action>: <message>` and yield 1.
 */
export async function runSkillCommand(cmd: SkillCommandArgs): Promise<number> {
	try {
		return await HANDLERS[cmd.action](cmd);
	} catch (error) {
		if (error instanceof CliUsageError) throw error;
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`skill ${cmd.action}: ${message}\n`);
		return 1;
	}
}
