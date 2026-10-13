export { DomainError, ErrorCode, isDomainError } from './errors.ts'
export { DataRootLease } from './instance.ts'
export { DomainService, hasDependencyCycle } from './service.ts'
export { LachesisDomain, closeDataRoot, type Config as LachesisDomainConfig } from './plugin.ts'
export type {
  Actor,
  ActorKind,
  BindRunInput,
  Claim,
  ClaimOptions,
  DeliveryInput,
  DomainIssueInput,
  EvaluateInput,
  IssueAttachmentBytes,
  IdempotencyRef,
  IssueComment,
  IssueDetail,
  ListEventsFilter,
  ListIssuesFilter,
  OpenDomainOptions,
  PendingQuestion,
  PendingQuestionItem,
  ProfileHistoryEntry,
  RecoveredRun,
  RunDetail,
  RunFacts,
  StoredMessage,
} from './types.ts'

import { DomainService } from './service.ts'
import type { OpenDomainOptions } from './types.ts'

export function openDomain(databasePath: string | OpenDomainOptions): DomainService {
  return DomainService.open(typeof databasePath === 'string' ? { databasePath } : databasePath)
}
export { default } from './plugin.ts'
export { resolveProfileConfig } from './profile-config.ts'
export { buildIssueContext } from './issue-context.ts'
