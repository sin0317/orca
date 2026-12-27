// A client from before a rule's source counts it as a missing connector and throws naming it, so it
// gets each automation without those rules. Local callers and newer clients see all.
import type { AutomationEventTrigger } from '#shared/automation-event-triggers'
import { isGoogleTrigger } from '#shared/automation-google-triggers'
import type { Automation } from '#shared/automations/automation-definition'
import {
  AUTOMATION_CHAT_APP_MESSAGES_RUNTIME_CAPABILITY,
  AUTOMATION_TELEGRAM_MESSAGES_RUNTIME_CAPABILITY
} from '#shared/automations/automation-runtime-capabilities'
import { GOOGLE_TRIGGERS_RUNTIME_CAPABILITY } from '#shared/google/google-connect-types'
import type { RuntimeCapability } from '#shared/remote-runtime/protocol/protocol-version'
import type { RpcContext } from './core'

export function automationForClient<A extends Pick<Automation, 'on'>>(
  automation: A,
  { clientCapabilities }: Pick<RpcContext, 'clientCapabilities'>
): A {
  if (!clientCapabilities || !automation.on) {
    return automation
  }
  const reads = (capability: RuntimeCapability): boolean => clientCapabilities.includes(capability)
  const hidden = (rule: AutomationEventTrigger): boolean =>
    (isGoogleTrigger(rule) && !reads(GOOGLE_TRIGGERS_RUNTIME_CAPABILITY)) ||
    (rule.source === 'lark' && !reads(AUTOMATION_CHAT_APP_MESSAGES_RUNTIME_CAPABILITY)) ||
    (rule.source === 'telegram' && !reads(AUTOMATION_TELEGRAM_MESSAGES_RUNTIME_CAPABILITY))
  const on = automation.on.filter((rule) => !hidden(rule))
  return on.length === automation.on.length ? automation : { ...automation, on }
}
