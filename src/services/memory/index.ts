/** 记忆功能的对外入口：聊天侧只从这里取上下文、整理与状态。 */
export {
  buildMemoryRequestContext,
  cancelInitialGeneration,
  clearMemory,
  disableMemory,
  enableMemory,
  estimateInitialGeneration,
  exportMemory,
  generateInitialMemory,
  importMemory,
  isAutoExtractEnabled,
  isMemoryEnabled,
  loadMemory,
  memorySize,
  onMemoryNotice,
  regenerateProfile,
  runMemoryExtraction,
  saveProfile,
  setAutoExtract,
  updateMemoryItem,
  addMemoryItem,
  removeMemoryItem,
  useMemory,
  type GenerationProgress,
  type GenerationResult,
} from './store.js'

export { memoryKindLabel, memoryStats, normalizeMemoryDoc, MEMORY_KIND_LIST } from './doc.js'

export type {
  MemoryDoc,
  MemoryItem,
  MemoryKind,
  MemoryOps,
  MemoryReadSnapshot,
  MemoryWriteSnapshot,
} from './types.js'

export { MEMORY_LIMITS } from './types.js'
