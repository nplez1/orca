import { normalizeSshConfigAlias } from '../../../../../../shared/remote-runtime/ssh/ssh-config-alias'
import { isSshConfigSourcedTarget } from '../../../../../../shared/remote-runtime/ssh/ssh-target-source'
import type { SshTarget } from '../../../../../../shared/remote-runtime/ssh/ssh-types'

/** Alias-owning fields, plus visibility when the caller has the full row. */
type SshTargetAliasCandidate = Pick<SshTarget, 'configHost' | 'label' | 'host'> &
  Partial<Pick<SshTarget, 'hidden'>>

export type SshTargetIdentity = Pick<
  SshTarget,
  'configHost' | 'label' | 'host' | 'port' | 'username' | 'source'
>

/** fork-comment-ok: the port-22 and blank-user widenings are this fork's, and neither is inferable
 *  from the signature. True when an existing Orca host is the same endpoint as this candidate, on any
 *  port or user it cannot be told apart from. */
export function isDuplicateSshTarget(
  existingTargets: readonly SshTargetIdentity[],
  candidate: Pick<SshTarget, 'configHost' | 'host' | 'port' | 'username'>
): boolean {
  // Hosts and aliases compare case-insensitively, like the config picker’s ownership check.
  const host = normalizeSshConfigAlias(candidate.host)
  const alias = normalizeSshConfigAlias(candidate.configHost)
  if (alias && alias !== host) {
    return existingTargets.some((target) => getOccupiedAliases(target).includes(alias))
  }
  return existingTargets.some((target) => {
    // An imported config Host owns its name even without HostName: config sync keys on it.
    if (isSshConfigSourcedTarget(target)) {
      return getOccupiedAliases(target).includes(host)
    }
    const targetHost = normalizeSshConfigAlias(target.host)
    return (
      // A target on another host that reserves this name as its alias or label.
      (targetHost !== host && getOccupiedAliases(target).includes(host)) ||
      // Manual adds default configHost to host, so only port/user tell such targets apart.
      (normalizeSshConfigAlias(target.configHost) === host &&
        targetHost === host &&
        // A saved port 22 yields to the ssh -G Port at connect time, so it may be any port.
        (target.port === 22 || target.port === candidate.port) &&
        isSameSshUser(target.username, candidate.username))
    )
  })
}

/** True when an existing Orca host already owns this config alias / label. */
export function isDuplicateSshTargetAlias(args: {
  existingTargets: readonly SshTargetAliasCandidate[]
  configHost: string
  label: string
  host: string
}): boolean {
  return findDuplicateSshTargetAlias(args) !== null
}

/** The existing host that owns this alias, so the caller can say whether it is hidden. */
export function findDuplicateSshTargetAlias({
  existingTargets,
  configHost,
  label,
  host
}: {
  existingTargets: readonly SshTargetAliasCandidate[]
  configHost: string
  label: string
  host: string
}): SshTargetAliasCandidate | null {
  // Why: the config picker's `alreadyInOrca` flag compares lowercased aliases; match it or the
  // two checks disagree on case-only variants.
  const alias =
    normalizeSshConfigAlias(configHost) ||
    normalizeSshConfigAlias(label) ||
    normalizeSshConfigAlias(host)
  if (!alias) {
    return null
  }
  return existingTargets.find((target) => getOccupiedAliases(target).includes(alias)) ?? null
}

/** Both configHost and label reserve aliases, matching the picker’s disabled choices. */
function getOccupiedAliases(target: Pick<SshTarget, 'configHost' | 'label' | 'host'>): string[] {
  const occupied = [target.configHost, target.label].map(normalizeSshConfigAlias).filter(Boolean)
  return occupied.length > 0 ? occupied : [normalizeSshConfigAlias(target.host)].filter(Boolean)
}

/** A blank user matches any user; otherwise users compare case-sensitively. */
function isSameSshUser(left: string, right: string): boolean {
  return !left || !right || left === right
}
