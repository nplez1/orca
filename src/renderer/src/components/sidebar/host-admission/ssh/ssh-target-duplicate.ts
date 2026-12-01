import { normalizeSshConfigAlias } from '../../../../../../shared/remote-runtime/ssh/ssh-config-alias'
import { isSshConfigSourcedTarget } from '../../../../../../shared/remote-runtime/ssh/ssh-target-source'
import type { SshTarget } from '../../../../../../shared/remote-runtime/ssh/ssh-types'

/** Alias-owning fields, plus visibility when the caller has the full row. */
type SshTargetAliasCandidate = Pick<SshTarget, 'configHost' | 'label' | 'host'> &
  Partial<Pick<SshTarget, 'hidden'>>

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
function getOccupiedAliases(target: SshTargetIdentity): string[] {
  const occupied = [target.configHost, target.label].map(normalizeSshConfigAlias).filter(Boolean)
  return occupied.length > 0 ? occupied : [normalizeSshConfigAlias(target.host)].filter(Boolean)
}

/** A blank user matches any user; otherwise users compare case-sensitively. */
function isSameSshUser(left: string, right: string): boolean {
  return !left || !right || left === right
}
