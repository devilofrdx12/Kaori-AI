import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, InArgs, InStatement, ResultSet, TransactionMode } from "@tursodatabase/serverless/compat";

export type QueryTraceEntry = {
  verb: string;
  tables: string[];
  mode: "execute" | "batch";
  batchSize?: number;
  startMs: number;
  endMs: number;
  seq: number;
};

export type QueryTraceContext = {
  label: string;
  startedAtMs: number;
  nextSeq: number;
  entries: QueryTraceEntry[];
};

const queryTraceStorage = new AsyncLocalStorage<QueryTraceContext>();

export function isQueryTraceEnabled(): boolean {
  return process.env.KAORI_QUERY_TRACE === "1";
}

function extractSqlSummary(sql: string): { verb: string; tables: string[] } {
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .trim();
  const verbMatch = cleaned.match(/^([A-Za-z]+)/);
  const verb = verbMatch ? verbMatch[1].toUpperCase() : "UNKNOWN";

  const tables = new Set<string>();
  const tableRegex = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?/gi;
  let match: RegExpExecArray | null;
  while ((match = tableRegex.exec(cleaned)) !== null) {
    const name = match[1].toLowerCase();
    if (name !== "select" && name !== "if" && name !== "not" && name !== "exists") {
      tables.add(name);
    }
  }
  return { verb, tables: [...tables] };
}

function statementSql(stmt: InStatement): string {
  return typeof stmt === "string" ? stmt : stmt.sql;
}

export async function runWithQueryTrace<T>(
  label: string,
  fn: () => Promise<T>
): Promise<{ result: T; trace: QueryTraceContext }> {
  const ctx: QueryTraceContext = {
    label,
    startedAtMs: performance.now(),
    nextSeq: 1,
    entries: [],
  };
  const result = await queryTraceStorage.run(ctx, fn);
  return { result, trace: ctx };
}

export function getCurrentQueryTrace(): QueryTraceContext | undefined {
  return queryTraceStorage.getStore();
}

/**
 * Counts how many sequential round-trip waves occurred by grouping entries
 * whose [startMs, endMs] intervals overlap as a single parallel wave.
 */
export function countSequentialWaves(entries: readonly QueryTraceEntry[]): number {
  if (entries.length === 0) return 0;
  const sorted = [...entries].sort((a, b) => a.startMs - b.startMs);
  let waves = 1;
  let currentWaveEnd = sorted[0].endMs;
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].startMs >= currentWaveEnd) {
      waves += 1;
      currentWaveEnd = sorted[i].endMs;
    } else if (sorted[i].endMs > currentWaveEnd) {
      currentWaveEnd = sorted[i].endMs;
    }
  }
  return waves;
}

/**
 * Wraps a Turso client for per-request query tracing ONLY when
 * `KAORI_QUERY_TRACE === "1"` and an AsyncLocalStorage trace context is active.
 * Never records SQL args, bind values, or secrets.
 */
export function wrapClientForQueryTrace(client: Client): Client {
  if (!isQueryTraceEnabled()) return client;

  const active = queryTraceStorage.getStore();
  if (!active) return client;

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return async (stmt: InStatement | { sql: string; args?: InArgs }): Promise<ResultSet> => {
          const ctx = queryTraceStorage.getStore();
          if (!ctx) return target.execute(stmt as InStatement);

          const { verb, tables } = extractSqlSummary(statementSql(stmt as InStatement));
          const startMs = performance.now() - ctx.startedAtMs;
          const seq = ctx.nextSeq++;
          try {
            return await target.execute(stmt as InStatement);
          } finally {
            ctx.entries.push({
              verb,
              tables,
              mode: "execute",
              startMs,
              endMs: performance.now() - ctx.startedAtMs,
              seq,
            });
          }
        };
      }
      if (prop === "batch") {
        return async (stmts: InStatement[], mode?: TransactionMode): Promise<ResultSet[]> => {
          const ctx = queryTraceStorage.getStore();
          if (!ctx) return target.batch(stmts, mode);

          const tables = new Set<string>();
          const verbs = new Set<string>();
          for (const stmt of stmts) {
            const summary = extractSqlSummary(statementSql(stmt));
            verbs.add(summary.verb);
            for (const t of summary.tables) tables.add(t);
          }
          const startMs = performance.now() - ctx.startedAtMs;
          const seq = ctx.nextSeq++;
          try {
            return await target.batch(stmts, mode);
          } finally {
            ctx.entries.push({
              verb: [...verbs].join("+"),
              tables: [...tables],
              mode: "batch",
              batchSize: stmts.length,
              startMs,
              endMs: performance.now() - ctx.startedAtMs,
              seq,
            });
          }
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
