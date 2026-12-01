import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OmRelevance } from "../shared/om-contracts.ts";
import type {
  AgentLedgerMeta,
  DropRecord,
  FoldRecord,
  ObservationRecord,
  ReflectionRecord,
  SourceCacheRecord,
} from "./types.ts";

export function defaultLedgerDbPath(): string {
  const override = process.env.PASEO_OM_DB_PATH?.trim();
  if (override) return override;
  return path.join(
    os.homedir(),
    ".paseo",
    "plugins-data",
    "observational-memory",
    "ledger.sqlite",
  );
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export class ObservationalMemoryLedgerStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string = defaultLedgerDbPath()) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS om_agents (
        agent_id TEXT PRIMARY KEY,
        workspace_id TEXT,
        cwd TEXT NOT NULL DEFAULT '',
        provider TEXT,
        model TEXT,
        timeline_epoch TEXT,
        synced_up_to_seq INTEGER NOT NULL DEFAULT 0,
        observed_up_to_seq INTEGER NOT NULL DEFAULT 0,
        reflected_up_to_seq INTEGER NOT NULL DEFAULT 0,
        empty_observe_watermark_tokens INTEGER NOT NULL DEFAULT 0,
        last_compaction_seq INTEGER NOT NULL DEFAULT 0,
        last_full_fold_seq INTEGER NOT NULL DEFAULT 0,
        fold_count INTEGER NOT NULL DEFAULT 0,
        provider_context_tokens INTEGER,
        provider_context_window INTEGER,
        bridge_context_tokens INTEGER,
        bridge_context_window INTEGER,
        bridge_compact_epoch INTEGER NOT NULL DEFAULT 0,
        bridge_injected_epoch INTEGER NOT NULL DEFAULT 0,
        pending_rollover INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_run_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS om_observations (
        agent_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        relevance TEXT NOT NULL,
        source_entry_ids_json TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_om_observations_agent_seq
        ON om_observations (agent_id, seq);

      CREATE TABLE IF NOT EXISTS om_reflections (
        agent_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        supporting_obs_ids_json TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_om_reflections_agent_seq
        ON om_reflections (agent_id, seq);

      CREATE TABLE IF NOT EXISTS om_drops (
        agent_id TEXT NOT NULL,
        observation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, observation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_om_drops_agent_seq
        ON om_drops (agent_id, seq);

      CREATE TABLE IF NOT EXISTS om_folds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        full_fold INTEGER NOT NULL,
        reflection_ids_json TEXT NOT NULL,
        observation_ids_json TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_om_folds_agent_id
        ON om_folds (agent_id, id DESC);

      CREATE TABLE IF NOT EXISTS om_source_cache (
        agent_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        seq_start INTEGER NOT NULL,
        seq_end INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        kind TEXT NOT NULL,
        turn_id TEXT,
        serialized_text TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        PRIMARY KEY (agent_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS idx_om_source_cache_agent_seq
        ON om_source_cache (agent_id, seq_end);
    `);
  }

  close(): void {
    this.db.close();
  }

  getAgentMeta(agentId: string): AgentLedgerMeta | null {
    const row = this.db
      .prepare("SELECT * FROM om_agents WHERE agent_id = ?")
      .get(agentId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapAgentMeta(row);
  }

  ensureAgentMeta(
    agentId: string,
    seed: {
      workspaceId?: string | null;
      cwd?: string;
      provider?: string | null;
      model?: string | null;
    } = {},
  ): AgentLedgerMeta {
    const existing = this.getAgentMeta(agentId);
    const now = new Date().toISOString();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO om_agents (
            agent_id, workspace_id, cwd, provider, model, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          agentId,
          seed.workspaceId ?? null,
          seed.cwd ?? "",
          seed.provider ?? null,
          seed.model ?? null,
          now,
        );
      return this.getAgentMeta(agentId)!;
    }
    const nextWorkspaceId =
      seed.workspaceId !== undefined ? seed.workspaceId : existing.workspaceId;
    const nextCwd = seed.cwd !== undefined && seed.cwd !== "" ? seed.cwd : existing.cwd;
    const nextProvider = seed.provider !== undefined ? seed.provider : existing.provider;
    const nextModel = seed.model !== undefined ? seed.model : existing.model;
    if (
      nextWorkspaceId !== existing.workspaceId ||
      nextCwd !== existing.cwd ||
      nextProvider !== existing.provider ||
      nextModel !== existing.model
    ) {
      this.db
        .prepare(
          `UPDATE om_agents
           SET workspace_id = ?, cwd = ?, provider = ?, model = ?, updated_at = ?
           WHERE agent_id = ?`,
        )
        .run(nextWorkspaceId, nextCwd, nextProvider, nextModel, now, agentId);
      return this.getAgentMeta(agentId)!;
    }
    return existing;
  }

  updateAgentMeta(
    agentId: string,
    patch: Partial<Omit<AgentLedgerMeta, "agentId" | "updatedAt">>,
  ): AgentLedgerMeta {
    this.ensureAgentMeta(agentId);
    const sets: string[] = [];
    const params: (string | number | null)[] = [];

    const assign = (col: string, val: string | number | null | boolean | undefined) => {
      if (val === undefined) return;
      sets.push(`${col} = ?`);
      params.push(typeof val === "boolean" ? (val ? 1 : 0) : val);
    };

    assign("workspace_id", patch.workspaceId);
    assign("cwd", patch.cwd);
    assign("provider", patch.provider);
    assign("model", patch.model);
    assign("timeline_epoch", patch.timelineEpoch);
    assign("synced_up_to_seq", patch.syncedUpToSeq);
    assign("observed_up_to_seq", patch.observedUpToSeq);
    assign("reflected_up_to_seq", patch.reflectedUpToSeq);
    assign("empty_observe_watermark_tokens", patch.emptyObserveWatermarkTokens);
    assign("last_compaction_seq", patch.lastCompactionSeq);
    assign("last_full_fold_seq", patch.lastFullFoldSeq);
    assign("fold_count", patch.foldCount);
    assign("provider_context_tokens", patch.providerContextTokens);
    assign("provider_context_window", patch.providerContextWindow);
    assign("bridge_context_tokens", patch.bridgeContextTokens);
    assign("bridge_context_window", patch.bridgeContextWindow);
    assign("bridge_compact_epoch", patch.bridgeCompactEpoch);
    assign("bridge_injected_epoch", patch.bridgeInjectedEpoch);
    assign("pending_rollover", patch.pendingRollover);
    assign("last_error", patch.lastError);
    assign("last_run_at", patch.lastRunAt);

    sets.push("updated_at = ?");
    params.push(new Date().toISOString());
    params.push(agentId);

    this.db.prepare(`UPDATE om_agents SET ${sets.join(", ")} WHERE agent_id = ?`).run(...params);
    return this.getAgentMeta(agentId)!;
  }

  upsertSourceEntries(records: SourceCacheRecord[]): void {
    if (records.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO om_source_cache (
        agent_id, entry_id, seq_start, seq_end, timestamp, kind, turn_id,
        serialized_text, raw_text, token_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, entry_id) DO UPDATE SET
        seq_start = excluded.seq_start,
        seq_end = excluded.seq_end,
        timestamp = excluded.timestamp,
        kind = excluded.kind,
        turn_id = excluded.turn_id,
        serialized_text = excluded.serialized_text,
        raw_text = excluded.raw_text,
        token_count = excluded.token_count
    `);
    this.db.exec("BEGIN");
    try {
      for (const r of records) {
        stmt.run(
          r.agentId,
          r.entryId,
          r.seqStart,
          r.seqEnd,
          r.timestamp,
          r.kind,
          r.turnId,
          r.serializedText,
          r.rawText,
          r.tokenCount,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listSourceEntriesAfter(agentId: string, afterSeq: number): SourceCacheRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM om_source_cache
         WHERE agent_id = ? AND seq_end > ?
         ORDER BY seq_start ASC, seq_end ASC`,
      )
      .all(agentId, afterSeq) as Record<string, unknown>[];
    return rows.map((row) => this.mapSourceCache(row));
  }

  getSourceEntriesByIds(agentId: string, entryIds: string[]): SourceCacheRecord[] {
    if (entryIds.length === 0) return [];
    const placeholders = entryIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM om_source_cache
         WHERE agent_id = ? AND entry_id IN (${placeholders})
         ORDER BY seq_start ASC, seq_end ASC`,
      )
      .all(agentId, ...entryIds) as Record<string, unknown>[];
    return rows.map((row) => this.mapSourceCache(row));
  }

  sumSourceTokensAfter(agentId: string, afterSeq: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(token_count), 0) AS total
         FROM om_source_cache
         WHERE agent_id = ? AND seq_end > ?`,
      )
      .get(agentId, afterSeq) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  clearSourceCache(agentId: string): void {
    this.db.prepare("DELETE FROM om_source_cache WHERE agent_id = ?").run(agentId);
  }

  appendObservations(records: ObservationRecord[]): ObservationRecord[] {
    if (records.length === 0) return [];
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO om_observations (
        agent_id, id, seq, content, timestamp, relevance,
        source_entry_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const inserted: ObservationRecord[] = [];
    this.db.exec("BEGIN");
    try {
      for (const r of records) {
        const res = stmt.run(
          r.agentId,
          r.id,
          r.seq,
          r.content,
          r.timestamp,
          r.relevance,
          JSON.stringify(r.sourceEntryIds),
          r.tokenCount,
          r.createdAt,
        );
        if (res.changes > 0) inserted.push(r);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return inserted;
  }

  listObservations(agentId: string): ObservationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM om_observations
         WHERE agent_id = ?
         ORDER BY seq ASC, rowid ASC`,
      )
      .all(agentId) as Record<string, unknown>[];
    return rows.map((row) => this.mapObservation(row));
  }

  getObservationById(agentId: string, id: string): ObservationRecord | null {
    const row = this.db
      .prepare("SELECT * FROM om_observations WHERE agent_id = ? AND id = ?")
      .get(agentId, id) as Record<string, unknown> | undefined;
    return row ? this.mapObservation(row) : null;
  }

  appendReflections(records: ReflectionRecord[]): ReflectionRecord[] {
    if (records.length === 0) return [];
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO om_reflections (
        agent_id, id, seq, content, supporting_obs_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const inserted: ReflectionRecord[] = [];
    this.db.exec("BEGIN");
    try {
      for (const r of records) {
        const res = stmt.run(
          r.agentId,
          r.id,
          r.seq,
          r.content,
          JSON.stringify(r.supportingObservationIds),
          r.tokenCount,
          r.createdAt,
        );
        if (res.changes > 0) inserted.push(r);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return inserted;
  }

  listReflections(agentId: string): ReflectionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM om_reflections
         WHERE agent_id = ?
         ORDER BY seq ASC, rowid ASC`,
      )
      .all(agentId) as Record<string, unknown>[];
    return rows.map((row) => this.mapReflection(row));
  }

  getReflectionById(agentId: string, id: string): ReflectionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM om_reflections WHERE agent_id = ? AND id = ?")
      .get(agentId, id) as Record<string, unknown> | undefined;
    return row ? this.mapReflection(row) : null;
  }

  appendDrops(records: DropRecord[]): DropRecord[] {
    if (records.length === 0) return [];
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO om_drops (
        agent_id, observation_id, seq, reason, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `);
    const inserted: DropRecord[] = [];
    this.db.exec("BEGIN");
    try {
      for (const r of records) {
        const res = stmt.run(r.agentId, r.observationId, r.seq, r.reason, r.createdAt);
        if (res.changes > 0) inserted.push(r);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return inserted;
  }

  listDrops(agentId: string): DropRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM om_drops
         WHERE agent_id = ?
         ORDER BY seq ASC, rowid ASC`,
      )
      .all(agentId) as Record<string, unknown>[];
    return rows.map((row) => this.mapDrop(row));
  }

  isObservationDropped(agentId: string, observationId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM om_drops WHERE agent_id = ? AND observation_id = ?")
      .get(agentId, observationId);
    return Boolean(row);
  }

  recordFold(input: Omit<FoldRecord, "id">): FoldRecord {
    const res = this.db
      .prepare(
        `INSERT INTO om_folds (
          agent_id, seq, full_fold, reflection_ids_json, observation_ids_json, summary_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.agentId,
        input.seq,
        input.fullFold ? 1 : 0,
        JSON.stringify(input.reflectionIds),
        JSON.stringify(input.observationIds),
        input.summaryText,
        input.createdAt,
      );
    return {
      id: Number(res.lastInsertRowid),
      ...input,
    };
  }

  getLatestFold(agentId: string): FoldRecord | null {
    const row = this.db
      .prepare("SELECT * FROM om_folds WHERE agent_id = ? ORDER BY id DESC LIMIT 1")
      .get(agentId) as Record<string, unknown> | undefined;
    return row ? this.mapFold(row) : null;
  }

  resetAgent(agentId: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM om_observations WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM om_reflections WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM om_drops WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM om_folds WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM om_source_cache WHERE agent_id = ?").run(agentId);
      this.db
        .prepare(
          `UPDATE om_agents
           SET timeline_epoch = NULL,
               synced_up_to_seq = 0,
               observed_up_to_seq = 0,
               reflected_up_to_seq = 0,
               empty_observe_watermark_tokens = 0,
               last_compaction_seq = 0,
               last_full_fold_seq = 0,
               fold_count = 0,
               bridge_compact_epoch = 0,
               bridge_injected_epoch = 0,
               pending_rollover = 0,
               last_error = NULL,
               updated_at = ?
           WHERE agent_id = ?`,
        )
        .run(new Date().toISOString(), agentId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private mapAgentMeta(row: Record<string, unknown>): AgentLedgerMeta {
    return {
      agentId: String(row.agent_id),
      workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : null,
      cwd: String(row.cwd ?? ""),
      provider: typeof row.provider === "string" ? row.provider : null,
      model: typeof row.model === "string" ? row.model : null,
      timelineEpoch: typeof row.timeline_epoch === "string" ? row.timeline_epoch : null,
      syncedUpToSeq: Number(row.synced_up_to_seq ?? 0),
      observedUpToSeq: Number(row.observed_up_to_seq ?? 0),
      reflectedUpToSeq: Number(row.reflected_up_to_seq ?? 0),
      emptyObserveWatermarkTokens: Number(row.empty_observe_watermark_tokens ?? 0),
      lastCompactionSeq: Number(row.last_compaction_seq ?? 0),
      lastFullFoldSeq: Number(row.last_full_fold_seq ?? 0),
      foldCount: Number(row.fold_count ?? 0),
      providerContextTokens:
        typeof row.provider_context_tokens === "number" ? row.provider_context_tokens : null,
      providerContextWindow:
        typeof row.provider_context_window === "number" ? row.provider_context_window : null,
      bridgeContextTokens:
        typeof row.bridge_context_tokens === "number" ? row.bridge_context_tokens : null,
      bridgeContextWindow:
        typeof row.bridge_context_window === "number" ? row.bridge_context_window : null,
      bridgeCompactEpoch: Number(row.bridge_compact_epoch ?? 0),
      bridgeInjectedEpoch: Number(row.bridge_injected_epoch ?? 0),
      pendingRollover: Number(row.pending_rollover ?? 0) !== 0,
      lastError: typeof row.last_error === "string" ? row.last_error : null,
      lastRunAt: typeof row.last_run_at === "string" ? row.last_run_at : null,
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  private mapObservation(row: Record<string, unknown>): ObservationRecord {
    return {
      id: String(row.id),
      agentId: String(row.agent_id),
      seq: Number(row.seq),
      content: String(row.content),
      timestamp: String(row.timestamp),
      relevance: String(row.relevance) as OmRelevance,
      sourceEntryIds: parseJsonStringArray(row.source_entry_ids_json),
      tokenCount: Number(row.token_count),
      createdAt: String(row.created_at),
    };
  }

  private mapReflection(row: Record<string, unknown>): ReflectionRecord {
    return {
      id: String(row.id),
      agentId: String(row.agent_id),
      seq: Number(row.seq),
      content: String(row.content),
      supportingObservationIds: parseJsonStringArray(row.supporting_obs_ids_json),
      tokenCount: Number(row.token_count),
      createdAt: String(row.created_at),
    };
  }

  private mapDrop(row: Record<string, unknown>): DropRecord {
    return {
      agentId: String(row.agent_id),
      observationId: String(row.observation_id),
      seq: Number(row.seq),
      reason: typeof row.reason === "string" ? row.reason : null,
      createdAt: String(row.created_at),
    };
  }

  private mapFold(row: Record<string, unknown>): FoldRecord {
    return {
      id: Number(row.id),
      agentId: String(row.agent_id),
      seq: Number(row.seq),
      fullFold: Number(row.full_fold) !== 0,
      reflectionIds: parseJsonStringArray(row.reflection_ids_json),
      observationIds: parseJsonStringArray(row.observation_ids_json),
      summaryText: String(row.summary_text),
      createdAt: String(row.created_at),
    };
  }

  private mapSourceCache(row: Record<string, unknown>): SourceCacheRecord {
    return {
      agentId: String(row.agent_id),
      entryId: String(row.entry_id),
      seqStart: Number(row.seq_start),
      seqEnd: Number(row.seq_end),
      timestamp: String(row.timestamp),
      kind: String(row.kind),
      turnId: typeof row.turn_id === "string" ? row.turn_id : null,
      serializedText: String(row.serialized_text),
      rawText: String(row.raw_text),
      tokenCount: Number(row.token_count),
    };
  }
}
