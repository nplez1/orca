import type { CommandSpec } from '../discovery/command-spec'
import { LOCAL_COMMAND_FLAGS } from '../arguments/args'

export const VM_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['vm', 'recipe', 'extend'],
    summary: 'Run a per-workspace environment recipe extend hook against a stored recipe result',
    rootHelp: {
      section: 'Environment Recipes',
      summary: 'Run a per-workspace environment recipe extend hook'
    },
    usage:
      'orca vm recipe extend <recipe-id> --recipe-result <file> --lifetime <duration> [--repo-path <path>] [--write-result <file>] [--timeout-ms <ms>] [--json]',
    allowedFlags: [
      ...LOCAL_COMMAND_FLAGS,
      'recipe-id',
      'repo-path',
      'recipe-result',
      'write-result',
      'lifetime',
      'timeout-ms'
    ],
    positionalArgs: ['recipe-id'],
    notes: [
      'Runs the recipe extend hook from the command line, without the desktop app, so a provider author can exercise it before relying on it.',
      'The recipe result is the JSON object the create script printed, saved to a file.',
      'The lifetime must be one the recipe declares in extendDurations. `--write-result <file>` saves the updated result as JSON (written whole or not at all, mode 0600), which is what a destroy hook parses and what makes a second extend or destroy consume the new deadline instead of the stale lease. Point it at --recipe-result to replace the stored result in place.',
      'The hook is stopped after 120000 ms unless --timeout-ms says otherwise, and the command then fails with the transcript so a stuck hook cannot hang a script.',
      'stdout carries a readable summary, not that JSON, and a failure goes to stderr with exit 1, so a redirect never captures an error. Every relative path resolves against the invoking directory.',
      'Extending a live lease from the app also updates the persisted runtime; this command only reports what the hook produced.'
    ],
    examples: [
      'orca vm recipe extend cloud-sandbox --recipe-result ./result.json --lifetime 4h --write-result ./result.json',
      'orca vm recipe extend cloud-sandbox --recipe-result ./result.json --lifetime 4h --timeout-ms 30000 --json'
    ]
  },
  {
    path: ['vm', 'recipe', 'doctor'],
    summary: 'Validate a per-workspace environment recipe without provisioning by default',
    rootHelp: {
      section: 'Environment Recipes',
      summary: 'Validate a per-workspace environment recipe'
    },
    usage:
      'orca vm recipe doctor <recipe-id> [--repo-path <path>] [--provision|--connect] [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'recipe-id', 'repo-path', 'provision', 'connect'],
    positionalArgs: ['recipe-id'],
    notes: [
      'Reads environmentRecipes from orca.yaml in the repo path, validates the selected recipe, and reports agent-friendly checks.',
      'This default mode is non-destructive and does not run the recipe command.',
      'Use --provision or --connect to run the recipe, validate its result, and run cleanup when configured.'
    ],
    examples: [
      'orca vm recipe doctor cloud-sandbox',
      'orca vm recipe doctor cloud-sandbox --repo-path /path/to/repo --json',
      'orca vm recipe doctor cloud-sandbox --provision --json'
    ]
  }
]
