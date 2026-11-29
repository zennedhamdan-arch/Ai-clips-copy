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
  selectForRequirement,
  type CapabilityRequirement,
  type ModelRegistry,
  type RejectedModel,
  type RejectionReason,
  type RegisteredModel,
  type RequirementSelection,
  type SelectionOptions,
  type SelectionResult,
} from "./registry";

export {
  buildProductionPlan,
  modePlan,
  planTaskId,
  type PlannedTask,
} from "./plan";

export {
  WorkflowEngine,
  type EngineTask,
  type ExecutorContext,
  type ExecutorOutput,
  type TaskExecutor,
  type TaskPoller,
  type WorkflowOptions,
  type WorkflowResult,
  type WorkflowSnapshot,
} from "./workflow";

export {
  createDirector,
  director,
  type Director,
  type DirectorJob,
  type DirectorOptions,
  type ProductionReport,
  type TaskAssignment,
} from "./director";

export {
  createMusicWorker,
  createStructuredTextWorker,
  createVoiceWorker,
} from "./workers";

export {
  listJobTasks,
  loadWorkflowCheckpoint,
  saveWorkflowCheckpoint,
  taskRowsFromSnapshot,
  taskSlug,
  type JobTaskStatus,
} from "./taskstore";

export {
  buildSceneImagePrompt,
  extractImageFromResponse,
  generateSceneImage,
  looksLikeImage,
  shouldTryImageGeneration,
  type GeminiImageResponse,
  type ImageGenResult,
} from "./imagegen";

export {
  buildVideoPrompt,
  clampVideoDuration,
  createGeminiVideoProvider,
  extractVideoFromInteraction,
  generateVideo,
  looksLikeMp4,
  shouldTryVideoGeneration,
  type VideoGenProvider,
  type VideoGenResult,
  type VideoGenSubmission,
  type VideoPollState,
} from "./video";

export {
  addSpend,
  canSpend,
  describeBudget,
  remainingUsd,
  roundUsd,
  type JobCostBudget,
} from "./budget";

export {
  deriveProductionTasks,
  persistProductionCheckpoint,
  scheduleProductionCheckpoint,
  type ProductionFacts,
} from "./production-checkpoint";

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
