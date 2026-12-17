/**
 * `afk tools` — imported CLI tools (preview). Read-only slice: list, inspect, dry-run.
 *
 * Contract: this group MUST stay explicitly registered. `interactive` is the default
 * command with variadic input, so an unregistered `afk tools ...` would silently start
 * a REPL with "tools ..." as its first prompt. Unknown subcommands of a registered
 * group error in Commander instead.
 */
import type { Command } from 'commander';
import { loadCliImports } from '../../../agent/tools/cli-import/trust/index.js';
import { importsEnabled } from '../../../agent/tools/cli-import/policy.js';
import { dryRun, terminalConsent, trustedTerminal, type DryRunDeps } from './dry-run.js';
import { renderDryRun, renderInspect, renderList } from './render.js';
import { importViews } from './view.js';

export interface ToolsCommandDeps {
  readonly dryRun?: Partial<DryRunDeps>;
  readonly write?: (text: string) => void;
}

const KILL_SWITCH_NOTE = 'Imported CLI tools are off: set AFK_CLI_IMPORTS=1 (and leave AFK_CLI_IMPORTS_DISABLED unset) to register granted commands.';

export function registerToolsCommand(program: Command, deps: ToolsCommandDeps = {}): void {
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  const json = (value: unknown) => write(JSON.stringify(value, null, 2) + '\n');
  const tools = program.command('tools')
    .description('Imported CLI tools (preview): list, inspect and dry-run user-reviewed CLI imports');

  tools.command('list').description('List imported CLI definitions and grants from the local trust store')
    .option('--json', 'Print machine-readable JSON')
    .action((opts: { json?: boolean }) => {
      const { imports, storeDiagnostics } = importViews(loadCliImports());
      const enabled = importsEnabled();
      if (opts.json) return json({ importsEnabled: enabled, imports, diagnostics: storeDiagnostics });
      write(renderList(imports, storeDiagnostics));
      if (!enabled && imports.length) write(KILL_SWITCH_NOTE + '\n');
    });

  tools.command('inspect <name>').description('Show commands, parameters, exact argv previews and binding for one import')
    .option('--json', 'Print machine-readable JSON')
    .action((name: string, opts: { json?: boolean }) => {
      const { imports } = importViews(loadCliImports());
      const view = imports.find(item => item.namespace === name);
      if (!view) {
        process.exitCode = 2;
        const reason = `No imported CLI named "${name}". Run \`afk tools list\` to see imports.`;
        if (opts.json) json({ ok: false, reason });
        else process.stderr.write(reason + '\n');
        return;
      }
      if (opts.json) return json({ ok: true, importsEnabled: importsEnabled(), riskLabel: 'non-authoritative suggestion', import: view });
      write(renderInspect(view));
    });

  tools.command('dry-run <binary>')
    .description('Preview tools for one executable with bounded --version/--help probes; never imports or grants')
    .option('--namespace <name>', 'Namespace for the proposed tools (default: derived from the binary name)')
    .option('--json', 'Print a deterministic JSON preview')
    .action(async (target: string, opts: { namespace?: string; json?: boolean }) => {
      const result = await dryRun(target, opts.namespace ? { namespace: opts.namespace } : {}, {
        trusted: deps.dryRun?.trusted ?? trustedTerminal,
        consent: deps.dryRun?.consent ?? terminalConsent,
        ...(deps.dryRun?.interpreter ? { interpreter: deps.dryRun.interpreter } : {}),
        ...(deps.dryRun?.cwd ? { cwd: deps.dryRun.cwd } : {}),
      });
      if (!result.ok) process.exitCode = 2;
      if (opts.json) json(result);
      else write(renderDryRun(result));
    });
}
