// Clear the launching terminal’s inherited Orca identity so test branches depend on fixture env, not which agent launched runner.
// Clear the launching terminal's identity too: macOS /etc/zshrc and /etc/bashrc source /etc/{zsh,bash}rc_$TERM_PROGRAM.
// fork-comment-ok: an agent or bot shell exports the rest of CALLER_IDENTITY_ENV, and every handler that names a caller merges them into its host payload,
// so an exact-args case asserted the operator's identity instead of the tree's — a red gate verdict on a clean revision.
for (const name of [
  'ORCA_AGENT_SESSION_ID',
  'ORCA_BOT_TOOLS_TOKEN',
  'ORCA_MCP_TOKEN',
  'ORCA_TERMINAL_HANDLE',
  'ORCA_STRUCTURED_SESSION',
  'ORCA_WORKTREE_ID',
  'ORCA_WORKSPACE_ID',
  'ORCA_RUNTIME_SOURCE_ID',
  'ORCA_RUNTIME_SOURCE_INCARNATION',
  'ORCA_RUNTIME_SOURCE_PROFILE_PATH',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID'
]) {
  delete process.env[name]
}
