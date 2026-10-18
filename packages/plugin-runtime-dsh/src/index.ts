export { createDshAcpExecutor, DshAcpRuntime } from './executor.ts'
export { LocalHarnessRuntime } from './cli/runtime.ts'
export { AllmindHarnessDsh, type Config as AllmindHarnessDshConfig } from './plugin.ts'
export { RangeExitUnconfirmedError } from './errors.ts'
export { ExecutionPolicyError, RuntimeEnvironmentError, classifyRuntimeEnvironmentError } from './errors.ts'
export { disposeAcpChild, isManagedTerminationOutcome, SubprocessHost } from './subprocess.ts'
export { assertGrantableRoot, runSandboxRoot } from './sandbox.ts'
export { acpModelOptionValue } from './types.ts'
export { matchModel, modelCatalog, profileModelId, selectModelWire, type ModelEntry, type ModelMatch } from './cli/selection.ts'
export { resolveCliProgram, type ResolvedCliProgram } from './cli/command.ts'
export {
  ACP_MODEL_CONFIG_ID,
  ACP_PROVIDER_DEFAULT_REASONING,
  ACP_REASONING_CONFIG_ID,
  ACP_SDK_VERSION,
  DEFAULT_RUN_BOUNDARY_MODE,
  DEFAULT_RUN_SANDBOX_MODE,
  DSH_ACP_PROFILE,
  DSH_VERSION,
} from './types.ts'
export type {
  CliProgramSource,
  DeliveryStatus,
  DshAcpExecutor,
  ExecutableInspection,
  ExecutionPolicyRequest,
  ExecutionPolicySupport,
  ExecutorOptions,
  PermissionAnswer,
  PermissionMode,
  PermissionOption,
  ProcessFacts,
  PromptReceipt,
  RouteSelection,
  RunEvent,
  RunHandle,
  RunBoundaryMode,
  RunOutcome,
  RunSandboxFacts,
  RunSandboxMode,
  RunSandboxSpec,
  RunSpec,
  RunState,
  RuntimeReadiness,
} from './types.ts'
export { default } from './plugin.ts'
