import { withRemoteRuntimeConnectionHint } from '#shared/remote-runtime/remote-runtime-connection-hint'
import { classifyRuntimeEnvironmentHost } from '#shared/remote-runtime/host-catalog/runtime-environment-host-kind'
import { isEphemeralVmRuntimeEnvironment } from '#shared/remote-runtime/host-catalog/runtime-environments'
import type { KnownRuntimeEnvironment } from '#shared/remote-runtime/host-catalog/runtime-environments'
import { isRuntimeRelayEndpoint } from '#shared/remote-runtime/pairing/runtime-relay-endpoint'
import {
  isRemoteRuntimeUnreachableMessage,
  REMOTE_RUNTIME_UNREACHABLE_RE
} from '#shared/remote-runtime/remote-runtime-client-error-classification'

const WSL_CONNECT_PLACE = 'Settings → Remote Orca Servers'

const EPHEMERAL_VM_ENDPOINT_HINT =
  'Orca created this VM, so this is not a network setup problem: Settings → Ephemeral VMs shows its state and can release the machine.'

/**
 * Why not Tailscale: an ephemeral VM is a machine Orca allocated through the recipe's provider,
 * so the tailnet advice is about a topology the user never chose — and the remedy is on this
 * desktop, not on their network. Named before `classifyRuntimeEnvironmentHost` because a VM is
 * reached over the network (or an SSH tunnel) and would otherwise classify as one.
 */
function withEphemeralVmUnreachableHint(message: string): string {
  if (!isRemoteRuntimeUnreachableMessage(message)) {
    return message
  }
  // Why: same idempotence as the Tailscale hint — a re-wrapped error must not gain it twice.
  if (message.endsWith(EPHEMERAL_VM_ENDPOINT_HINT)) {
    return message
  }
  return `${message} ${EPHEMERAL_VM_ENDPOINT_HINT}`
}

export function withRuntimeUnreachableHint(
  environment: Pick<KnownRuntimeEnvironment, 'orcadDeployment' | 'source' | 'sshAccess'>,
  message: string,
  endpoint: string | null | undefined
): string {
  if (isEphemeralVmRuntimeEnvironment(environment)) {
    return withEphemeralVmUnreachableHint(message)
  }
  const host = classifyRuntimeEnvironmentHost(environment)
  switch (host.kind) {
    case 'network':
      // A Relay link already crosses networks and has no direct address for Tailscale.
      return endpoint && isRuntimeRelayEndpoint(endpoint)
        ? message
        : withRemoteRuntimeConnectionHint(message, endpoint)
    case 'ssh':
      // An SSH tunnel already crosses networks; Tailscale cannot help it.
      return message
    case 'wsl':
      // WSL is reached locally through wsl.exe; a Tailscale hint cannot help.
      // A message that already says where to connect needs no second advice.
      return REMOTE_RUNTIME_UNREACHABLE_RE.test(message) && !message.includes(WSL_CONNECT_PLACE)
        ? `${message} The Orca server in the WSL distro ${host.deployment.distro} isn’t answering; connect it again in ${WSL_CONNECT_PLACE} → WSL hosts.`
        : message
  }
}
