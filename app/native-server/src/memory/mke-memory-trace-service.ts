import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import {
  BrowserObjectRepository,
  MemoryTraceRepository,
  type BusinessSuccessVerdict,
  type MemoryFeedbackEvent,
  type MemoryTrace,
} from './db';
import { BoundedAsyncBrowserObjectWriteQueue } from './mke-browser-object-write-queue';
import {
  digestBrowserWorldSnapshotObjects,
  recordBrowserObjectsFromToolResult,
  recordBrowserWorldSnapshotObjects,
} from './mke-browser-object-trace-projector';
import {
  BrowserWorldSnapshotCoalescer,
  type BrowserWorldSnapshotRecordResult,
} from './mke-browser-world-snapshot-coalescer';
import {
  recordAiBusinessFeedback as recordAiBusinessFeedbackWithRepo,
  type RecordMkeAiBusinessFeedbackInput,
} from './mke-ai-feedback-recorder';
import {
  parseFirstTextPayload,
  sanitizeResultSummaryForMemory,
  sanitizeValue,
} from './mke-memory-sanitizer';
import { digestResult, type ParsedResultDigest } from './mke-memory-tool-result-digest';
import {
  readActionabilityBoolean,
  readArray,
  readBoolean,
  readNestedObject,
  readNumber,
  readObject,
  readString,
} from './mke-memory-value-readers';
import { logger } from '../logging/logger';

export {
  MkeAiFeedbackValidationError,
  type RecordMkeAiBusinessFeedbackInput,
} from './mke-ai-feedback-recorder';

const DEFAULT_ASYNC_BROWSER_OBJECT_WRITE_QUEUE_LIMIT = 128;
const mkeMemoryTraceLogger = logger.child('mke-memory-trace');

export interface RecordMkeToolCallTraceInput {
  taskId: string;
  taskIntent?: string | null;
  aiClient?: string | null;
  toolName: string;
  stepId: string;
  sequenceIndex?: number | null;
  requestParams: unknown;
  requestAtMs: number;
  responseAtMs?: number;
  result: CallToolResult;
  resultSummary?: string | null;
  errorCode?: string | null;
  browserContextKey?: string | null;
}

export interface RecordBrowserWorldSnapshotInput {
  browserWorld: unknown;
  observedAtMs?: number;
  browserContextKey?: string | null;
}

export interface MkeMemoryTraceServiceOptions {
  asyncBrowserObjectWriteQueueLimit?: number;
  /**
   * Minimum time between two BrowserWorld heartbeat snapshot writes. Unchanged
   * snapshots are never rewritten; changed ones wait for this interval or for
   * a reader to call `flushBrowserWorldSnapshot`.
   */
  browserWorldSnapshotMinPersistIntervalMs?: number;
  nowMs?: () => number;
}

function readRequestNumber(request: Record<string, unknown> | null, key: string): number | null {
  return readNumber(request?.[key]);
}

function readOptionalText(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export class MkeMemoryTraceService {
  private readonly asyncBrowserObjectWrites: BoundedAsyncBrowserObjectWriteQueue;
  private readonly browserWorldSnapshots: BrowserWorldSnapshotCoalescer;

  constructor(
    private readonly repo: MemoryTraceRepository,
    private readonly browserObjects?: BrowserObjectRepository,
    private readonly options: MkeMemoryTraceServiceOptions = {},
  ) {
    this.asyncBrowserObjectWrites = new BoundedAsyncBrowserObjectWriteQueue(
      options.asyncBrowserObjectWriteQueueLimit ?? DEFAULT_ASYNC_BROWSER_OBJECT_WRITE_QUEUE_LIMIT,
    );
    this.browserWorldSnapshots = new BrowserWorldSnapshotCoalescer({
      digest: (snapshot) => digestBrowserWorldSnapshotObjects(snapshot),
      persist: (snapshot) =>
        recordBrowserWorldSnapshotObjects({
          browserObjects: this.browserObjects,
          browserWorld: snapshot.browserWorld,
          observedAtMs: snapshot.observedAtMs,
          browserContextKey: snapshot.browserContextKey,
          logger: mkeMemoryTraceLogger,
        }),
      minPersistIntervalMs: options.browserWorldSnapshotMinPersistIntervalMs,
      nowMs: options.nowMs,
    });
  }

  public recordToolCall(input: RecordMkeToolCallTraceInput): MemoryTrace {
    const requestObject = readObject(input.requestParams);
    const responseAtMs = input.responseAtMs ?? Date.now();
    const payload = parseFirstTextPayload(input.result);
    const digest = digestResult(input.result, input.toolName, payload);
    const tabId = digest.tabId ?? readRequestNumber(requestObject, 'tabId');
    const windowId = digest.windowId ?? readRequestNumber(requestObject, 'windowId');
    const toolSuccess = input.result.isError !== true;

    const trace = this.repo.append({
      taskId: input.taskId,
      taskIntent: input.taskIntent ?? null,
      aiClient: input.aiClient ?? null,
      toolName: input.toolName,
      toolCallId: input.stepId,
      sequenceIndex: input.sequenceIndex ?? null,
      requestParams: sanitizeValue(input.requestParams, input.toolName),
      requestAt: new Date(input.requestAtMs).toISOString(),
      response: digest.response,
      responseAt: new Date(responseAtMs).toISOString(),
      durationMs: Math.max(0, responseAtMs - input.requestAtMs),
      toolSuccess,
      businessSuccess: digest.businessSuccess,
      resultSummary: sanitizeResultSummaryForMemory(input.resultSummary, input.toolName, payload),
      errorCode: input.errorCode ?? null,
      tabId,
      windowId,
      browserContextKey: input.browserContextKey ?? null,
      siteFamily: digest.siteFamily,
      pageUrlPattern: digest.pageUrlPattern,
      pageRole: digest.pageRole,
      pageState: digest.pageState,
      pageModelKey: digest.pageModelKey,
      perceptionObjects: digest.perceptionObjects,
      actionTarget: digest.actionTarget,
      preObservation: digest.preObservation,
      postObservation: digest.postObservation,
      postActionDelta: digest.postActionDelta,
      sourceRoute: digest.sourceRoute,
      selectedDataSource: digest.selectedDataSource,
      freshness: digest.freshness,
      fallbackUsed: digest.fallbackUsed,
      nextRequiredCheck: digest.nextRequiredCheck,
      redactionState: 'redacted',
      createdAt: new Date(responseAtMs).toISOString(),
    });
    this.asyncBrowserObjectWrites.enqueue({
      traceId: trace.traceId,
      toolName: input.toolName,
      run: () => {
        // A tool result can rewrite a subset of the tab rows with a newer
        // timestamp. Let the next heartbeat or reader restore the full surface.
        this.browserWorldSnapshots.invalidate();
        return recordBrowserObjectsFromToolResult({
          browserObjects: this.browserObjects,
          trace,
          payload,
          toolName: input.toolName,
          observedAt: new Date(responseAtMs).toISOString(),
          browserContextKey: input.browserContextKey ?? null,
          logger: mkeMemoryTraceLogger,
        });
      },
    });
    return trace;
  }

  /**
   * Records a BrowserWorld heartbeat snapshot. An unchanged snapshot is not
   * rewritten, and a changed one is written at most once per
   * `browserWorldSnapshotMinPersistIntervalMs`; readers of the browser surface
   * call `flushBrowserWorldSnapshot` first.
   */
  public recordBrowserWorldSnapshot(
    input: RecordBrowserWorldSnapshotInput,
  ): BrowserWorldSnapshotRecordResult {
    if (!this.browserObjects) return 'ignored';
    return this.browserWorldSnapshots.record(input);
  }

  /** Writes the newest BrowserWorld snapshot if it is not stored yet. */
  public flushBrowserWorldSnapshot(): boolean {
    if (!this.browserObjects) return false;
    return this.browserWorldSnapshots.flush();
  }

  /** The stored browser objects were cleared; the next snapshot is written at once. */
  public resetBrowserWorldSnapshot(): void {
    this.browserWorldSnapshots.reset();
  }

  public flushAsyncWrites(): Promise<void> {
    return this.asyncBrowserObjectWrites.flush();
  }

  public discardPendingAsyncWrites(): void {
    this.asyncBrowserObjectWrites.discardPending();
  }

  public recordAiBusinessFeedback(
    input: RecordMkeAiBusinessFeedbackInput,
  ): MemoryTrace | undefined {
    return recordAiBusinessFeedbackWithRepo({ repo: this.repo, feedback: input });
  }

  public recordRejectedAiBusinessFeedback(input: {
    traceId: string;
    taskId?: string | null;
    toolName?: string | null;
    toolCallId?: string | null;
    sequenceIndex?: number | null;
    traceBindingHash?: string | null;
    evaluationScope?: 'step' | 'task' | null;
    businessStatus: BusinessSuccessVerdict;
    confidence?: number | null;
    reasonCode?: string | null;
    summary?: string | null;
    evaluationVersion?: string | null;
    rubricVersion?: string | null;
    evaluatorModel?: string | null;
    userGoalSnapshot?: string | null;
    experienceCandidate?: boolean | null;
    sourceToolName?: string | null;
    sourceToolCallId?: string | null;
    rejectionCode: string;
    rejectionMessage: string;
    receivedAt?: string;
  }): boolean {
    const trace = this.repo.get(input.traceId);
    if (!trace) return false;
    const receivedAt = input.receivedAt ?? new Date().toISOString();
    const evaluationVersion = readOptionalText(input.evaluationVersion) ?? 'ai_feedback_v1';
    const rubricVersion = readOptionalText(input.rubricVersion) ?? 'tabrix_ai_business_feedback_v1';
    const evaluatorModel = readOptionalText(input.evaluatorModel);
    const userGoalSnapshot = readOptionalText(input.userGoalSnapshot);
    this.repo.insertFeedbackEvent({
      traceId: trace.traceId,
      taskId: trace.taskId,
      toolName: trace.toolName,
      toolCallId: trace.toolCallId,
      sequenceIndex: trace.sequenceIndex,
      traceBindingHash: input.traceBindingHash ?? '',
      evaluationScope: input.evaluationScope === 'task' ? 'task' : 'step',
      evaluationVersion,
      rubricVersion,
      evaluatorModel,
      businessStatus: input.businessStatus,
      confidence: input.confidence ?? null,
      reasonCode: input.reasonCode ?? null,
      summary: input.summary ?? null,
      userGoalSnapshot,
      experienceCandidate: false,
      sourceToolName: input.sourceToolName ?? null,
      sourceToolCallId: input.sourceToolCallId ?? null,
      accepted: false,
      rejectionCode: input.rejectionCode,
      rejectionMessage: input.rejectionMessage,
      payload: sanitizeValue(
        {
          sourceKind: 'ai_feedback_rejected',
          traceId: trace.traceId,
          businessStatus: input.businessStatus,
          reasonCode: input.reasonCode ?? null,
          rejectionCode: input.rejectionCode,
          rejectionMessage: input.rejectionMessage,
          evaluationVersion,
          rubricVersion,
          ...(evaluatorModel ? { evaluatorModel } : {}),
          ...(userGoalSnapshot ? { userGoalSnapshot } : {}),
          requestedExperienceCandidate: input.experienceCandidate ?? null,
          experienceCandidate: false,
        },
        'tabrix_ai_business_feedback',
      ),
      createdAt: receivedAt,
    });
    return true;
  }

  public get(traceId: string): MemoryTrace | undefined {
    return this.repo.get(traceId);
  }

  public listFeedbackEventsByTrace(traceId: string): MemoryFeedbackEvent[] {
    return this.repo.listFeedbackEventsByTrace(traceId);
  }

  public listByTask(taskId: string): MemoryTrace[] {
    return this.repo.listByTask(taskId);
  }

  public count(): number {
    return this.repo.count();
  }

  public clear(): void {
    this.repo.clear();
  }
}
