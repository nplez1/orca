import { PROTOCOL_VERSION } from '../../protocol/daemon-protocol-version'
import {
  LEGACY_MAC_DAEMON_JOB_LABEL_PREFIX,
  MAC_DAEMON_JOB_LABEL_PREFIX,
  macDaemonJobLabelWith
} from '../../../fork/install-layout-names'

/** Keep labels stable across upgrades, isolated by profile, protocol, and optional role suffix. */
export function macDaemonJobLabel(
  userDataPath: string,
  protocolVersion = PROTOCOL_VERSION,
  labelSuffix?: string
): string {
  const label = macDaemonJobLabelWith(MAC_DAEMON_JOB_LABEL_PREFIX, userDataPath, protocolVersion)
  return labelSuffix ? `${label}.${labelSuffix}` : label
}

export function legacyMacDaemonJobLabel(
  userDataPath: string,
  protocolVersion = PROTOCOL_VERSION
): string {
  return macDaemonJobLabelWith(LEGACY_MAC_DAEMON_JOB_LABEL_PREFIX, userDataPath, protocolVersion)
}
