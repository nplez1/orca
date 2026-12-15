/**
 * The Windows half of the look-around gate's generated source: PowerShell's own word rules and the
 * cmd.exe ones. Text, not code Orca runs - the gate is a single self-contained file, so the template
 * in `fork-read-only-gate.ts` interpolates this where it otherwise stood inline.
 */
export const PI_LOOK_AROUND_WINDOWS_GATE_SOURCE = `function powerShellWordRefusal(parts) {
  for (const { text, quoted } of parts) {
    if (quoted && text.includes('"')) {
      return syntaxRefusal("a double quote inside 'single quotes' in PowerShell")
    }
    if (quoted && (text === '' || text.endsWith('\\\\'))) {
      return syntaxRefusal("'" + text + "' (empty or ending in \\\\) in PowerShell")
    }
    if (!quoted && text.startsWith('@')) {
      return syntaxRefusal('"' + text + '" (splatting in PowerShell)')
    }
    if (!quoted && text.includes(',')) {
      return syntaxRefusal(
        '"' + text + '" (an array in PowerShell; repeat the flag per value, as in --json a --json b)'
      )
    }
  }
  return null
}

function windowsLauncherWordRefusal(parts) {
  for (const { text, quoted } of parts) {
    if (quoted && /[&|<>^%!]/.test(text)) {
      return syntaxRefusal("'" + text + "' (cmd.exe reads & | < > ^ % ! even in quotes on Windows)")
    }
    if (quoted && /[,;]/.test(text) && !/[ \\t]/.test(text)) {
      return syntaxRefusal(
        "'" + text + "' (cmd.exe splits a value at , or ; when it has no space; repeat the flag per value, as in --json a --json b)"
      )
    }
  }
  return null
}`
