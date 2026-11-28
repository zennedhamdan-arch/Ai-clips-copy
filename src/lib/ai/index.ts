/**
 * ClipForge AI — capability registry + specialist worker contracts.
 *
 * Phase 1 foundation. The existing provider routers (analyze.ts, audio/)
 * remain the execution layer and are untouched; this package is the
 * capability-aware SELECTION layer the AI Director (Phase 2) uses to assign
 * specialists, and the contract the new image/video adapters (Phases 3–4)
 * will register into.
 */

export {
  CAPABILITIES,
  isCapability,
  type Capability,
  type ProviderPricing,
} from "./capabilities";

export {
  buildClipForgeRegistry,
  createModelRegistry,
  evaluateModelAvailability,
  modelRegistry,
  type ModelRegistry,
  type RejectedModel,
  type RejectionReason,
  type RegisteredModel,
  type SelectionOptions,
  type SelectionResult,
} from "./registry";

export {
  canTransitionTask,
  isTerminalTask,
  selectWorkerProvider,
  TERMINAL_TASK_STATUSES,
  TASK_STATUSES,
  WORKER_CAPABILITIES,
  WORKER_ROLES,
  type AiWorker,
  type EditPlan,
  type EditPlanInput,
  type FactCheckInput,
  type FactCheckReport,
  type ImageRequest,
  type ImageResult,
  type MusicRequest,
  type MusicResult,
  type QualityCheckInput,
  type QualityCheckReport,
  type ResearchInput,
  type ResearchNotes,
  type ScriptInput,
  type ScriptOutput,
  type TaskStatus,
  type VideoGenRequest,
  type VideoGenTask,
  type VideoGenTaskStatus,
  type VisualPlan,
  type VisualPlanInput,
  type VoiceRequest,
  type VoiceResult,
  type WorkerCapabilityRequirement,
  type WorkerRole,
  type WorkerSelection,
  type WorkerTask,
} from "./contracts";
